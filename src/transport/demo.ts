import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesk } from './server.js';
import { minute, type Role } from '../core.js';

const directory = mkdtempSync(join(tmpdir(), 'compute-desk-demo-'));
const stamp = (at: string) => '2026-12-10T' + at + ':00Z';
let clock = minute(new Date(stamp('09:00')));
let serial = 0;
const server = createDesk({
    file: join(directory, 'desk.json'),
    clock: () => clock,
    onError: error => console.error(error),
});
server.listen(0, '127.0.0.1');
try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    async function call(role: Role, id: string, path: string, body?: object) {
        const response = await fetch(base + path, {
            method: body ? 'POST' : 'GET',
            body: body ? JSON.stringify(body) : undefined,
            headers: {
                'x-desk-role': role,
                'x-desk-user': id,
                'idempotency-key': 'demo-' + ++serial,
                'content-type': 'application/json',
            },
        });
        const result = await response.json();
        if (!response.ok) {
            throw new Error(JSON.stringify({ path, status: response.status, result }));
        }
        return result.result;
    }
    await call('dispatcher', 'desk', '/pools', {
        id: 'pool', supplier: 'vendor', region: 'east', profile: 'render-small', capacity: 2,
    });
    await call('supplier', 'vendor', '/pools/pool/tariffs', {
        id: 'regular', start: stamp('09:00'), end: stamp('18:00'), unitRate: 2, bookingFee: 10, cancelFee: 2,
    });
    await call('finance', 'accounts', '/wallets', { tenant: 'studio' });
    await call('finance', 'accounts', '/wallets/studio/credit', { payment: 'credit01', amount: 500 });
    await call('finance', 'accounts', '/vouchers', {
        id: 'grant', tenant: 'studio', region: 'east', expiresAt: stamp('18:00'), amount: 30,
    });
    await call('tenant', 'studio', '/quotes', {
        id: 'shoot', poolId: 'pool', start: stamp('12:00'), end: stamp('13:00'), units: 1,
        maximum: 150, timeout: 20, voucherId: 'grant',
    });
    const reservation = await call('tenant', 'studio', '/quotes/shoot/confirm', {});
    clock = minute(new Date(stamp('12:05')));
    await call('supplier', 'vendor', '/orders/shoot/activate', {});
    clock = minute(new Date(stamp('12:25')));
    await call('supplier', 'vendor', '/orders/shoot/close-service', {});
    await call('supplier', 'vendor', '/meter-reports', { entries: [
        { orderId: 'shoot', receipt: 'usage2', start: stamp('12:15'), end: stamp('12:25'), unitMinutes: 5 },
        { orderId: 'shoot', receipt: 'usage1', start: stamp('12:05'), end: stamp('12:15'), unitMinutes: 8 },
    ] });
    const receipt = await call('finance', 'accounts', '/orders/shoot/invoice', { receipt: 'bill-shoot' });
    const ledger = await call('tenant', 'studio', '/wallets/studio');
    const audit = await call('finance', 'accounts', '/invoices/bill-shoot');
    assert.equal(reservation.commitment.ceiling, 130);
    assert.equal(receipt.invoice.total, 36);
    assert.equal(receipt.invoice.wallet, 6);
    assert.equal(receipt.invoice.voucher, 30);
    assert.equal(ledger.wallet.held, 0);
    assert.equal(ledger.wallet.available, 494);
    assert.deepEqual(ledger.problems, []);
    assert.deepEqual(audit.meterReceipts, ['usage1', 'usage2']);
    console.log(JSON.stringify({ booked: reservation.order.id, paid: receipt.invoice.total,
        voucher: receipt.invoice.voucher, balance: ledger.wallet.available, metering: audit.meterReceipts }, null, 2));
} finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
}
