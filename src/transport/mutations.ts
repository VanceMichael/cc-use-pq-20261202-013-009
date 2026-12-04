import { absent, allow, denied, lookup, owns, type Actor, type Minute } from '../core.js';
import type { State } from '../store.js';
import * as inventory from '../inventory/pools.js';
import * as accounts from '../billing/ledger.js';
import * as pricing from '../billing/tariffs.js';
import { ingest } from '../metering/deliveries.js';
import * as usage from '../metering/usage.js';
import * as contract from '../orders/contracts.js';
import * as workflow from '../orders/workflow.js';
import * as input from './input.js';

export interface Input {
    state: State;
    actor: Actor;
    data: input.ObjectInput;
    ids: string[];
    now: Minute;
}

export interface Route {
    path: RegExp;
    action: string;
    execute: (input: Input) => unknown;
}

function pool(context: Input) {
    return inventory.getPool(context.state.inventory, context.ids[0]);
}

function controlledPool(context: Input) {
    const record = pool(context);
    owns(context.actor, 'supplier', record.supplier);
    return record;
}

function quoted(context: Input) {
    const record = contract.quoteById(context.state.quotes, context.ids[0]);
    owns(context.actor, 'tenant', record.tenant);
    return record;
}

function order(context: Input) {
    return contract.orderById(context.state.orders, context.ids[0]);
}

export const mutations: Route[] = [
    {
        path: /^\/pools$/,
        action: 'open_pool',
        execute: ({ state, actor, data }) => {
            allow(actor, 'dispatcher');
            return inventory.register(state.inventory, input.pool(data));
        },
    },
    {
        path: /^\/pools\/([^/]+)\/capacity$/,
        action: 'resize_pool',
        execute: context => {
            const record = controlledPool(context);
            const capacity = input.count(context.data.capacity, '库存', 1, 256);
            return inventory.changeCapacity(context.state.inventory, record.id, capacity, context.now);
        },
    },
    {
        path: /^\/pools\/([^/]+)\/state$/,
        action: 'change_pool_state',
        execute: context => {
            const { state, now, data } = context;
            const record = controlledPool(context);
            const next = input.pick(data.state, '状态', ['open', 'draining']);
            inventory.changeState(state.inventory, record.id, next);
            const affected = next === 'draining' ? Object.values(state.quotes)
                .filter(offer => offer.poolId === record.id && offer.phase === 'offered')
                .map(offer => offer.id) : [];
            return { pool: record, withdrawn: workflow.retireOffers(state, affected, '资源池暂停接单', now) };
        },
    },
    {
        path: /^\/pools\/([^/]+)\/maintenance$/,
        action: 'add_maintenance',
        execute: context => {
            const { state, now, data } = context;
            const record = controlledPool(context);
            const maintenance = {
                id: input.identifier(data.id, '维护编号'),
                reason: input.explanation(data.reason, '维护理由'),
                ...input.window(data),
            };
            const affected = inventory.blockWindow(state.inventory, record.id, maintenance, now);
            const withdrawn = workflow.retireOffers(state, affected, '租用窗口与维护重合', now);
            return { pool: record, withdrawn };
        },
    },
    {
        path: /^\/pools\/([^/]+)\/maintenance\/([^/]+)\/clear$/,
        action: 'clear_maintenance',
        execute: context => {
            const record = controlledPool(context);
            return inventory.clearMaintenance(context.state.inventory, record.id, context.ids[1], context.now);
        },
    },
    {
        path: /^\/pools\/([^/]+)\/tariffs$/,
        action: 'add_tariff',
        execute: context => {
            const record = controlledPool(context);
            return pricing.add(context.state.tariffs, input.tariff(context.data, record.id), context.now);
        },
    },
    {
        path: /^\/pools\/([^/]+)\/tariffs\/([^/]+)\/withdraw$/,
        action: 'withdraw_tariff',
        execute: context => {
            const record = controlledPool(context);
            const tariff = lookup(context.state.tariffs, context.ids[1], '价目');
            if (tariff.poolId !== record.id) {
                absent('tariff_pool', '没有查到该资源池的价目');
            }
            return pricing.withdraw(tariff, context.now);
        },
    },
    {
        path: /^\/wallets$/,
        action: 'open_wallet',
        execute: ({ state, actor, data }) => {
            allow(actor, 'finance');
            return accounts.openWallet(state.ledger, input.identifier(data.tenant, '企业'));
        },
    },
    {
        path: /^\/wallets\/([^/]+)\/credit$/,
        action: 'credit_wallet',
        execute: ({ state, actor, ids, data, now }) => {
            allow(actor, 'finance');
            return accounts.credit(state.ledger, ids[0], input.identifier(data.payment, '充值凭据'),
                input.count(data.amount, '金额', 1, 1_000_000_000), now);
        },
    },
    {
        path: /^\/wallets\/([^/]+)\/withdraw$/,
        action: 'withdraw_wallet',
        execute: ({ state, actor, ids, data, now }) => {
            allow(actor, 'finance');
            return accounts.withdraw(state.ledger, ids[0], input.identifier(data.payment, '退款凭据'),
                input.count(data.amount, '金额', 1, 1_000_000_000), now);
        },
    },
    {
        path: /^\/wallets\/([^/]+)\/enabled$/,
        action: 'set_wallet_state',
        execute: ({ state, actor, ids, data }) => {
            allow(actor, 'finance');
            return accounts.setEnabled(state.ledger, ids[0], input.flag(data.enabled, '账户开放状态'));
        },
    },
    {
        path: /^\/vouchers$/,
        action: 'issue_voucher',
        execute: ({ state, actor, data, now }) => {
            allow(actor, 'finance');
            return accounts.issueVoucher(state.ledger, {
                id: input.identifier(data.id, '算力券'),
                tenant: input.identifier(data.tenant, '企业'),
                region: input.identifier(data.region, '地区'),
                expiresAt: input.time(data.expiresAt, '到期时刻'),
                amount: input.count(data.amount, '额度', 1, 1_000_000_000),
            }, now);
        },
    },
    {
        path: /^\/vouchers\/([^/]+)\/revoke$/,
        action: 'revoke_voucher',
        execute: ({ state, actor, ids, now }) => {
            allow(actor, 'finance');
            return accounts.revokeVoucher(state.ledger, ids[0], now);
        },
    },
    {
        path: /^\/quotes$/,
        action: 'issue_quote',
        execute: ({ state, actor, data, now }) => {
            allow(actor, 'tenant');
            return workflow.quote(state, input.quote(data, actor.id), now);
        },
    },
    {
        path: /^\/quotes\/([^/]+)\/cancel$/,
        action: 'void_quote',
        execute: context => workflow.discardQuote(context.state, quoted(context),
            input.explanation(context.data.reason, '撤销理由'), context.now),
    },
    {
        path: /^\/quotes\/([^/]+)\/confirm$/,
        action: 'confirm_quote',
        execute: context => workflow.confirm(context.state, quoted(context), context.now),
    },
    {
        path: /^\/orders\/([^/]+)\/activate$/,
        action: 'activate_order',
        execute: context => {
            const item = order(context);
            owns(context.actor, 'supplier', item.supplier);
            return workflow.activate(context.state, item, context.now);
        },
    },
    {
        path: /^\/orders\/([^/]+)\/close-service$/,
        action: 'close_service_window',
        execute: context => {
            const item = order(context);
            if (context.actor.role === 'tenant') {
                owns(context.actor, 'tenant', item.tenant);
            } else if (context.actor.role === 'supplier') {
                owns(context.actor, 'supplier', item.supplier);
                if (item.status !== 'running') {
                    denied();
                }
            } else {
                allow(context.actor, 'dispatcher');
            }
            return workflow.terminate(context.state, item, context.now);
        },
    },
    {
        path: /^\/orders\/([^/]+)\/readings$/,
        action: 'submit_usage',
        execute: context => {
            const item = order(context);
            owns(context.actor, 'supplier', item.supplier);
            const meter = lookup(context.state.meters, item.id, '计量记录');
            const source = context.data.source === undefined ? 'hall' : input.source(context.data.source);
            const outcome = usage.receive(meter, {
                ...input.window(context.data),
                receipt: input.identifier(context.data.receipt, '计量回执'),
                unitMinutes: input.count(context.data.unitMinutes, '资源分钟量', 0, 10_000_000),
                source,
            }, item.end, context.now);
            workflow.refreshAfterReading(item, meter);
            return { ...outcome.reading, replayed: outcome.replayed, late: outcome.late };
        },
    },
    {
        path: /^\/orders\/([^/]+)\/reconciliation-conclusion$/,
        action: 'record_reconciliation_conclusion',
        execute: context => {
            const item = order(context);
            allow(context.actor, 'dispatcher');
            return workflow.concludeUsage(context.state, item, {
                id: input.identifier(context.data.id, '结论编号'),
                ...input.window(context.data),
                unitMinutes: input.count(context.data.unitMinutes, '结论资源分钟量', 0, 10_000_000),
                reason: input.explanation(context.data.reason, '人工结论依据'),
            }, context.now);
        },
    },
    {
        path: /^\/orders\/([^/]+)\/invoice$/,
        action: 'settle_invoice',
        execute: context => {
            allow(context.actor, 'finance');
            return workflow.invoice(context.state, order(context), input.identifier(context.data.receipt, '结算回执'), context.now);
        },
    },
    {
        path: /^\/meter-reports$/,
        action: 'submit_usage_batch',
        execute: ({ state, actor, data, now }) => {
            allow(actor, 'supplier');
            const entries = input.list(data.entries, '批量计量', 64, item => ({
                orderId: input.identifier(item.orderId, '订单'),
                receipt: input.identifier(item.receipt, '计量回执'),
                unitMinutes: input.count(item.unitMinutes, '资源分钟量', 0, 10_000_000),
                source: item.source === undefined ? 'hall' : input.source(item.source),
                ...input.window(item),
            }));
            return ingest(state, actor.id, entries, now);
        },
    },
    {
        path: /^\/operations\/expire$/,
        action: 'expire_quotes',
        execute: ({ state, actor, now }) => {
            allow(actor, 'dispatcher');
            return { expired: workflow.expirySweep(state, now) };
        },
    },
];
