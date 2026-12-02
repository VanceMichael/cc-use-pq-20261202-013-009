import assert from 'node:assert/strict';
import test from 'node:test';
import { at, alternate, book, connect, dispatcher, finance, other, queryWindow, reading, request, seed,
    stamp, supplier, tenant } from './support.js';

test('乱序补齐后按实际资源分钟结算，未确认的尾账保留原资金承诺', async t => {
    const h = await connect(t);
    await seed(h);
    await h.send('/vouchers', finance, { id: 'grant', tenant: tenant.id, region: 'east', expiresAt: at('15:00'), amount: 30 });
    const result = await book(h, { ...request(), voucherId: 'grant' });
    assert.equal(result.result.commitment.walletHold, 100);
    h.time('12:05');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:25');
    await h.send('/orders/order/close-service', supplier, {});
    await h.send('/orders/order/readings', supplier, reading('late', '12:15','12:25', 5));
    await h.fail('/orders/order/invoice', finance, { receipt: 'bill' }, 409, 'usage_incomplete');
    const pending = await h.get('/operations/pending');
    assert.deepEqual(pending.needsUse[0].gaps, [{ start: stamp('12:05'), end: stamp('12:15') }]);
    assert.equal((await h.get('/wallets/studio')).wallet.held, 100);
    assert.equal((await h.get('/orders/order')).metering.sealedAt, undefined);
    await h.send('/orders/order/readings', supplier, reading('early', '12:05','12:15', 8));
    const billed = await h.send('/orders/order/invoice', finance, { receipt: 'bill' }, 'close-once');
    const replay = await h.send('/orders/order/invoice', finance, { receipt: 'bill' }, 'close-once');
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, billed.revision);
    assert.deepEqual(billed.result.invoice, {
        receipt: 'bill', at: stamp('12:25'), usage: 13, fee: 10, rate: 2, metered: 26, total: 36,
        voucher: 30, wallet: 6,
    });
    const account = await h.get('/wallets/studio', tenant);
    assert.equal(account.wallet.available, 794);
    assert.equal(account.wallet.held, 0);
    assert.equal(account.vouchers[0].redeemed, 30);
    assert.deepEqual(account.problems, []);
    const bill = await h.get('/invoices/bill', supplier);
    assert.deepEqual(bill.meterReceipts, ['early', 'late']);
    assert.equal(bill.commitment, undefined);
    const history = await h.get('/quotes/order/history', tenant);
    assert.equal(history[0].event, 'quote_issued');
    assert.equal(history.filter((e: {event:string}) => e.event === 'settled').length, 1);
});

test('批量供应商回报全成或全退，重复回执与跨边界数据不可污染已接收区间', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    await book(h, request('second'));
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    await h.send('/orders/second/activate', supplier, {});
    h.time('12:30');
    const segment = { orderId: 'order', ...reading('first-read', '12:00', '12:15', 10) };
    const invalid = { orderId: 'second', ...reading('bad', '12:15', '12:31', 7) };
    await h.fail('/meter-reports', supplier, { entries: [segment, invalid] }, 422, 'outside_usage');
    assert.deepEqual((await h.get('/orders/order')).metering.readings, []);
    const second = { orderId: 'second', ...reading('second-read', '12:15', '12:22', 7) };
    await h.fail('/meter-reports', alternate, { entries: [second] }, 409, 'foreign_meter');
    const report = await h.send('/meter-reports', supplier, { entries: [segment, second] });
    assert.equal(report.result.readings.length, 2);
    await h.fail('/meter-reports', supplier, { entries: [segment, segment] }, 422, 'duplicate_batch_entry');
    const repeated = await h.send('/meter-reports', supplier, { entries: [segment] });
    assert.equal(repeated.result.readings[0].replayed, true);
    await h.fail('/orders/order/readings', supplier, reading('first-read', '12:00','12:15', 9), 409, 'receipt_content');
    await h.fail('/orders/order/readings', supplier, reading('overlap', '12:13','12:20', 4), 409, 'overlap');
    await h.fail('/orders/order/readings', supplier, reading('impossible', '12:15','12:18', 5), 422, 'usage_limit');
    const missing = await h.get('/meter-reports/missing', supplier);
    assert.deepEqual(missing.map((m: {orderId:string;missing:unknown}) => [m.orderId,m.missing]), [
        ['second', [{ start: stamp('12:00'), end: stamp('12:15') }, { start: stamp('12:22'), end: stamp('12:30') }]],
        ['order', [{ start: stamp('12:15'), end: stamp('12:30') }]],
    ]);
});

test('供应池故障会冻结新承诺，现有租用可按停机时点关闭并免办理费', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    await h.send('/quotes', tenant, request('unconfirmed', 'pool', '13:00', '14:00'));
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:15');
    await h.send('/orders/order/readings', supplier, reading('usage', '12:00','12:10', 7));
    await h.fail('/pools/pool/incidents', alternate, { id: 'failure', title: '设备停机', observed: at('12:10') }, 403, 'forbidden');
    const failure = await h.send('/pools/pool/incidents', supplier, { id: 'failure', title: '设备停机', observed: at('12:10') });
    assert.deepEqual(failure.result.affected, ['order']);
    assert.deepEqual(failure.result.revoked, ['unconfirmed']);
    assert.equal((await h.get('/quotes/unconfirmed')).phase,'expired');
    await h.fail('/quotes', tenant, request('new', 'pool', '13:00','14:00'), 409, 'pool_fault');
    assert.deepEqual(await h.get('/market' + queryWindow('13:00','14:00') + '&profile=render-small'), []);
    const termination = await h.send('/orders/order/close-fault', dispatcher, { incidentId: 'failure' });
    assert.equal(termination.result.effectiveEnd, stamp('12:10'));
    const bill = await h.send('/orders/order/invoice', finance, { receipt: 'covered' });
    assert.equal(bill.result.invoice.total, 14);
    assert.equal(bill.result.invoice.fee, 0);
    const history = await h.get('/pools/pool/incidents', supplier);
    assert.deepEqual(history.incidents[0].linkedClosures, [{ id: 'order', billedMinutes: 7 }]);
    await h.send('/pools/pool/incidents/failure/restore', supplier, { explanation: '机柜重新上线' });
    assert.equal((await h.get('/pools/pool/incidents', supplier)).active, null);
    await h.send('/quotes', tenant, request('new', 'pool','13:00','14:00'));
});

test('初次未到场和中止从各自的费用规则出账，汇总跨出账日期的真账', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, request('cancel-1'));
    await book(h, request('missing-1'));
    await h.send('/orders/cancel-1/close-service', tenant, {});
    await h.send('/orders/cancel-1/invoice', finance, { receipt: 'for-cancel' });
    h.time('12:15');
    await h.fail('/orders/missing-1/close-service', tenant, {}, 409, 'in_service_window');
    h.time('13:00');
    assert.deepEqual((await h.get('/operations/pending')).unused, [{ id: 'missing-1', end: stamp('13:00') }]);
    await h.send('/orders/missing-1/close-service', dispatcher, {});
    await h.fail('/orders/missing-1/invoice', finance, { receipt: 'for-cancel' }, 409, 'exists');
    const billed = await h.send('/orders/missing-1/invoice', finance, { receipt: 'for-missing' });
    assert.equal(billed.result.outcome, 'no_show');
    assert.equal(billed.result.invoice.total, 10);
    const filter = queryWindow('09:00','14:00') + '&limit=1';
    const first = await h.get('/operations/reconcile' + filter, finance);
    assert.equal(first.total.billed, 13);
    assert.equal(first.total.wallet, 13);
    assert.equal(first.total.voucher, 0);
    assert.equal(first.total.unitMinutes, 0);
    assert.equal(first.next, 'cancel-1');
    assert.deepEqual(first.issues, []);
    const rest = await h.get('/operations/reconcile' + filter + '&after=' + first.next, finance);
    assert.deepEqual(rest.page.map((p: {orderId:string}) => p.orderId), ['missing-1']);
    assert.equal(rest.next, null);
    const denied = await fetch(h.origin + '/invoices/for-missing', { headers: {
        'x-desk-role': other.role, 'x-desk-user': other.id,
    } });
    assert.equal(denied.status, 403);
});

test('已报告跨故障时刻的计量不能被静默截断，冲突时保留现有用量和承诺', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:20');
    const used = reading('already', '12:00', '12:20', 4);
    await h.send('/orders/order/readings', supplier, used);
    await h.send('/pools/pool/incidents', supplier, { id: 'incident', title: '网络失联', observed: at('12:10') });
    await h.fail('/orders/order/close-fault', dispatcher, { incidentId: 'incident' }, 409, 'fault_conflicts_reading');
    const order = await h.get('/orders/order', tenant);
    assert.equal(order.status, 'running');
    assert.equal(order.allocation.state, 'booked');
    assert.equal(order.metering.provisionalTotal, 4);
    assert.equal(order.metering.stoppedAt, undefined);
    assert.equal(order.commitment.state, 'held');
    const pending = await h.get('/operations/pending');
    assert.equal(pending.live[0].id, 'order');
    assert.deepEqual(pending.readyForBill, []);
});

test('零用量必须以报告覆盖结束区间，凭据核验后才能实际出账', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:05');
    await h.send('/orders/order/close-service', supplier, {});
    await h.fail('/orders/order/invoice', finance, { receipt: 'zero' }, 409, 'usage_incomplete');
    const record = await h.send('/orders/order/readings', supplier, reading('idle', '12:00','12:05', 0));
    assert.equal(record.result.unitMinutes, 0);
    const pending = await h.get('/operations/pending');
    assert.deepEqual(pending.needsUse, []);
    assert.equal(pending.readyForBill[0].id, 'order');
    const billed = await h.send('/orders/order/invoice', finance, { receipt: 'zero' });
    assert.equal(billed.result.invoice.total, 10);
    assert.equal(billed.result.invoice.usage, 0);
    await h.fail('/orders/order/readings', supplier, reading('idle', '12:00','12:05', 0), 409, 'meter_sealed');
    assert.deepEqual((await h.get('/invoices/zero', tenant)).meterReceipts, ['idle']);
});
