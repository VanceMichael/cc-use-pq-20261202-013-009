import { conflict, invalid, lookup, unique, type Minute } from '../core.js';

export interface Wallet {
    tenant: string;
    credited: number;
    held: number;
    spent: number;
    enabled: boolean;
}

export interface Voucher {
    id: string;
    tenant: string;
    region: string;
    expiresAt: Minute;
    amount: number;
    reserved: number;
    redeemed: number;
    revokedAt?: Minute;
}

export interface Commitment {
    id: string;
    tenant: string;
    walletHold: number;
    voucherId?: string;
    voucherHold: number;
    ceiling: number;
    state: 'held' | 'closed';
    receipt?: string;
    walletPaid?: number;
    voucherPaid?: number;
    closedAt?: Minute;
}

interface LedgerEntry {
    key: string;
    tenant: string;
    voucher?: string;
    kind: 'credit' | 'withdraw' | 'hold' | 'charge' | 'release';
    amount: number;
    timestamp: Minute;
}

export interface Ledger {
    wallets: Record<string, Wallet>;
    vouchers: Record<string, Voucher>;
    commitments: Record<string, Commitment>;
    entries: LedgerEntry[];
    receipts: Record<string, string>;
}

export function openWallet(ledger: Ledger, tenant: string): Wallet {
    unique(ledger.wallets, tenant, '账户');
    const wallet = { tenant, credited: 0, held: 0, spent: 0, enabled: true };
    ledger.wallets[tenant] = wallet;
    return wallet;
}

function movement(ledger: Ledger, entry: LedgerEntry): void {
    if (entry.amount > 0) {
        ledger.entries.push(entry);
    }
}

function remaining(wallet: Wallet): number {
    return wallet.credited - wallet.held - wallet.spent;
}

export function credit(ledger: Ledger, tenant: string, key: string, amount: number, now: Minute) {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    if (ledger.entries.some(entry => entry.key === key && entry.kind === 'credit')) {
        conflict('credit_exists', '充值凭据已登记');
    }
    if (wallet.credited + amount > 1_000_000_000_000) {
        invalid('wallet_limit', '累计账户充值超过规模上限');
    }
    wallet.credited += amount;
    movement(ledger, { key, tenant, kind: 'credit', amount, timestamp: now });
    return wallet;
}

export function withdraw(ledger: Ledger, tenant: string, key: string, amount: number, now: Minute) {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    if (ledger.entries.some(entry => entry.key === key && entry.kind === 'withdraw')) {
        conflict('withdraw_exists', '退款凭据已登记');
    }
    if (amount > remaining(wallet)) {
        conflict('balance_promised', '只能退回仍可用的充值余额');
    }
    wallet.credited -= amount;
    movement(ledger, { key, tenant, kind: 'withdraw', amount, timestamp: now });
    return wallet;
}

export function setEnabled(ledger: Ledger, tenant: string, enabled: boolean): Wallet {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    wallet.enabled = enabled;
    return wallet;
}

export function issueVoucher(ledger: Ledger, input: Omit<Voucher, 'reserved' | 'redeemed' | 'revokedAt'>, now: Minute): Voucher {
    lookup(ledger.wallets, input.tenant, '账户');
    unique(ledger.vouchers, input.id, '算力券');
    if (input.expiresAt <= now) {
        invalid('voucher_deadline', '算力券不得从失效日期开始');
    }
    const voucher = { ...input, reserved: 0, redeemed: 0 };
    ledger.vouchers[voucher.id] = voucher;
    return voucher;
}

export function revokeVoucher(ledger: Ledger, id: string, now: Minute): Voucher {
    const voucher = lookup(ledger.vouchers, id, '算力券');
    if (voucher.revokedAt !== undefined) {
        conflict('voucher_revoked', '算力券已经撤销');
    }
    voucher.revokedAt = now;
    return voucher;
}

export function affordability(
    ledger: Ledger,
    tenant: string,
    region: string,
    endsAt: Minute,
    ceiling: number,
    now: Minute,
    voucherId?: string,
) {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    if (!wallet.enabled) {
        conflict('wallet_frozen', '账户已暂停新增资金承诺');
    }
    let voucherHold = 0;
    if (voucherId) {
        const voucher = lookup(ledger.vouchers, voucherId, '算力券');
        if (voucher.tenant !== tenant || voucher.region !== region || endsAt > voucher.expiresAt
            || now >= voucher.expiresAt || voucher.revokedAt !== undefined) {
            conflict('voucher_ineligible', '该算力券无法用于此次租用');
        }
        voucherHold = Math.min(ceiling, voucher.amount - voucher.reserved - voucher.redeemed);
        if (!voucherHold) {
            conflict('voucher_empty', '所选算力券暂无可用余额');
        }
    }
    const walletHold = ceiling - voucherHold;
    if (remaining(wallet) < walletHold) {
        conflict('insufficient_credit', '支付账户的可用余额不足以预留报价上限');
    }
    return { walletHold, voucherHold };
}

export function reserve(
    ledger: Ledger, id: string, tenant: string, region: string, endsAt: Minute,
    ceiling: number, now: Minute, voucherId?: string,
): Commitment {
    unique(ledger.commitments, id, '费用承诺');
    const { walletHold, voucherHold } = affordability(ledger, tenant, region, endsAt, ceiling, now, voucherId);
    const item: Commitment = { id, tenant, walletHold, voucherHold, voucherId, ceiling, state: 'held' };
    ledger.wallets[tenant].held += walletHold;
    if (voucherId) {
        ledger.vouchers[voucherId].reserved += voucherHold;
    }
    ledger.commitments[id] = item;
    movement(ledger, { key: id, tenant, kind: 'hold', amount: walletHold, timestamp: now });
    movement(ledger, { key: id, tenant, kind: 'hold', amount: voucherHold, voucher: voucherId, timestamp: now });
    return item;
}

export function reconcile(ledger: Ledger, id: string, receipt: string, total: number, now: Minute): Commitment {
    const item = lookup(ledger.commitments, id, '费用承诺');
    if (item.state !== 'held' || total < 0 || total > item.ceiling) {
        conflict('invalid_charge', '该费用已结清，或本次金额超出所承诺的范围');
    }
    unique(ledger.receipts, receipt, '结算回执');
    const wallet = ledger.wallets[item.tenant];
    const voucherPaid = Math.min(item.voucherHold, total);
    const walletPaid = total - voucherPaid;
    wallet.held -= item.walletHold;
    wallet.spent += walletPaid;
    if (item.voucherId) {
        const voucher = ledger.vouchers[item.voucherId];
        voucher.reserved -= item.voucherHold;
        voucher.redeemed += voucherPaid;
    }
    item.state = 'closed';
    item.receipt = receipt;
    item.closedAt = now;
    item.voucherPaid = voucherPaid;
    item.walletPaid = walletPaid;
    ledger.receipts[receipt] = id;
    const { tenant, voucherId } = item;
    movement(ledger, { key: id, tenant, kind: 'charge', amount: walletPaid, timestamp: now });
    movement(ledger, { key: id, tenant, kind: 'release', amount: item.walletHold - walletPaid, timestamp: now });
    movement(ledger, { key: id, tenant, kind: 'charge', amount: voucherPaid, voucher: voucherId, timestamp: now });
    movement(ledger, { key: id, tenant, kind: 'release', amount: item.voucherHold - voucherPaid, voucher: voucherId, timestamp: now });
    return item;
}

interface MoneyMovement {
    credit: number;
    withdraw: number;
    hold: number;
    charge: number;
    release: number;
}

function rolls(entries: LedgerEntry[]): MoneyMovement {
    const totals: MoneyMovement = { credit: 0, withdraw: 0, hold: 0, charge: 0, release: 0 };
    for (const entry of entries) {
        totals[entry.kind] += entry.amount;
    }
    return totals;
}

export function statement(ledger: Ledger, tenant: string, now: Minute, after: number, limit: number) {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    const entries = ledger.entries.filter(entry => entry.tenant === tenant);
    const walletEntry = rolls(entries.filter(entry => !entry.voucher));
    const problems: string[] = [];
    if (walletEntry.credit - walletEntry.withdraw !== wallet.credited
        || walletEntry.charge !== wallet.spent
        || walletEntry.hold - walletEntry.charge - walletEntry.release !== wallet.held) {
        problems.push('wallet_mismatch');
    }
    const vouchers = Object.values(ledger.vouchers).filter(item => item.tenant === tenant).map(item => {
        const summary = rolls(entries.filter(entry => entry.voucher === item.id));
        if (summary.charge !== item.redeemed || summary.hold - summary.charge - summary.release !== item.reserved) {
            problems.push(item.id + ':voucher_mismatch');
        }
        return {
            ...item,
            available: item.revokedAt !== undefined || now >= item.expiresAt ? 0 : item.amount - item.reserved - item.redeemed,
        };
    });
    const page = entries.slice(after, after + limit);
    return {
        wallet: { ...wallet, available: remaining(wallet) },
        vouchers,
        problems,
        entries: page,
        next: after + limit < entries.length ? after + limit : null,
    };
}
