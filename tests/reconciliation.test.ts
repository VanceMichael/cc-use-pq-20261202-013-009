import assert from 'node:assert/strict';
import test from 'node:test';
import { at, book, connect, dispatcher, finance, queryWindow, reading, request,
    seed, stamp, supplier, tenant } from './support.js';

function dualRequest(id = 'dual') {
    return { ...request(id), dualMetering: true };
}

function sourced(receipt: string, source: 'hall' | 'device', start: string, end: string, unitMinutes: number) {
    return { ...reading(receipt, start, end, unitMinutes), source };
}

async function startService(h: Awaited<ReturnType<typeof connect>>, id = 'dual') {
    h.time('12:00');
    await h.send('/orders/' + id + '/activate', supplier, {});
    h.time('12:30');
    await h.send('/orders/' + id + '/close-service', supplier, {});
}

test('双来源回报在边界对齐时核对一致，单方来件与空白进入待补核对且保留资金承诺', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, dualRequest());
    await startService(h);
    // 机房先报前 15 分钟，设备尚无回报。
    await h.send('/orders/dual/readings', supplier, sourced('h1', 'hall', '12:00', '12:15', 10));
    let order = await h.get('/orders/dual');
    assert.equal(order.status, 'reconciliation_pending');
    assert.equal(order.reconcileDueAt, stamp('12:30') + 24 * 60);
    const pending = await h.get('/operations/pending');
    assert.equal(pending.needsReconciliation[0].id, 'dual');
    assert.deepEqual(pending.needsReconciliation[0].unresolved, [
        { start: stamp('12:00'), end: stamp('12:30') },
    ]);
    const wallet = await h.get('/wallets/studio');
    assert.equal(wallet.wallet.held, 130);
    // 设备补齐同区间且用量一致，第二段只有设备来件，仍不可结算。
    await h.send('/orders/dual/readings', supplier, sourced('d1', 'device', '12:00', '12:15', 10));
    await h.send('/orders/dual/readings', supplier, sourced('d2', 'device', '12:15', '12:30', 8));
    order = await h.get('/orders/dual');
    assert.equal(order.status, 'reconciliation_pending');
    const rec = order.reconciliation;
    assert.deepEqual(rec.fragments.map((f: { status: string }) => f.status), ['matched', 'single_side']);
    assert.equal(rec.matchedUsage, 10);
    await h.fail('/orders/dual/invoice', finance, { receipt: 'bill' }, 409, 'usage_unreconciled');
    // 机房补齐后双方一致，可按已核对用量结单。
    await h.send('/orders/dual/readings', supplier, sourced('h2', 'hall', '12:15', '12:30', 8));
    order = await h.get('/orders/dual');
    assert.equal(order.status, 'awaiting_usage');
    assert.deepEqual(order.reconciliation.unresolved, []);
    const billed = await h.send('/orders/dual/invoice', finance, { receipt: 'bill' });
    assert.equal(billed.result.invoice.usage, 18);
    assert.equal(billed.result.invoice.total, 46);
    assert.deepEqual(billed.result.invoice.lines, [
        { start: stamp('12:00'), end: stamp('12:15'), basis: 'reported', unitMinutes: 10,
            hallReceipts: ['h1'], deviceReceipts: ['d1'] },
        { start: stamp('12:15'), end: stamp('12:30'), basis: 'reported', unitMinutes: 8,
            hallReceipts: ['h2'], deviceReceipts: ['d2'] },
    ]);
    const account = await h.get('/wallets/studio', tenant);
    assert.equal(account.wallet.held, 0);
});

test('不同分段粒度在边界证据足够时整块核对，仅凭总数不能声明片段一致', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, dualRequest());
    await startService(h);
    // 机房按半小时一段，设备按十五分钟一段，设备两段之和与机房整段一致。
    await h.send('/orders/dual/readings', supplier, sourced('h-half', 'hall', '12:00', '12:30', 20));
    await h.send('/orders/dual/readings', supplier, sourced('d-a', 'device', '12:00', '12:15', 11));
    await h.send('/orders/dual/readings', supplier, sourced('d-b', 'device', '12:15', '12:30', 9));
    const order = await h.get('/orders/dual');
    assert.deepEqual(order.reconciliation.fragments.map((f: { status: string }) => f.status),
        ['matched', 'matched']);
    assert.equal(order.reconciliation.matchedUsage, 20);
    assert.equal(order.status, 'awaiting_usage');
    // 总量对不上时整块判为来源冲突，不能按某个片段单独结算。
    const h2 = await connect(t);
    await seed(h2);
    await book(h2, dualRequest('conflict-order'));
    await startService(h2, 'conflict-order');
    await h2.send('/orders/conflict-order/readings', supplier, sourced('h-half', 'hall', '12:00', '12:30', 21));
    await h2.send('/orders/conflict-order/readings', supplier, sourced('d-a', 'device', '12:00', '12:15', 11));
    await h2.send('/orders/conflict-order/readings', supplier, sourced('d-b', 'device', '12:15', '12:30', 9));
    const conflictOrder = await h2.get('/orders/conflict-order');
    assert.deepEqual(conflictOrder.reconciliation.fragments.map((f: { status: string }) => f.status),
        ['source_conflict', 'source_conflict']);
    await h2.fail('/orders/conflict-order/invoice', finance, { receipt: 'bill' }, 409, 'usage_unreconciled');
});
test('同来源重送沿用原回执，新回执与旧事实冲突时保留两边事实供核对', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, dualRequest());
    await startService(h);
    await h.send('/orders/dual/readings', supplier, sourced('h1', 'hall', '12:00', '12:15', 10));
    await h.send('/orders/dual/readings', supplier, sourced('d1', 'device', '12:00', '12:15', 10));
    // 同回执同内容重送是重放；同回执改用量被拒绝，避免回执编号歧义。
    const replay = await h.send('/orders/dual/readings', supplier, sourced('h1', 'hall', '12:00', '12:15', 10));
    assert.equal(replay.result.replayed, true);
    await h.fail('/orders/dual/readings', supplier, sourced('h1', 'hall', '12:00', '12:15', 12),
        409, 'receipt_content');
    // 新回执覆盖同一区间但用量不同，两张回执都保留并标记冲突。
    await h.send('/orders/dual/readings', supplier, sourced('h1-corrected', 'hall', '12:00', '12:15', 12));
    const order = await h.get('/orders/dual');
    const states = Object.fromEntries(order.metering.readings
        .filter((r: { source: string }) => r.source === 'hall')
        .map((r: { receipt: string; state: string }) => [r.receipt, r.state]));
    assert.deepEqual(states, { h1: 'disputed', 'h1-corrected': 'disputed' });
    const fragment = order.reconciliation.fragments[0];
    assert.equal(fragment.status, 'source_conflict');
    // 完全重复的新回执仅标记 duplicate，不改变核对事实。
    const h3 = await connect(t);
    await seed(h3);
    await book(h3, dualRequest('dup-order'));
    await startService(h3, 'dup-order');
    await h3.send('/orders/dup-order/readings', supplier, sourced('h1', 'hall', '12:00', '12:15', 10));
    await h3.send('/orders/dup-order/readings', supplier, sourced('h1-copy', 'hall', '12:00', '12:15', 10));
    await h3.send('/orders/dup-order/readings', supplier, sourced('d1', 'device', '12:00', '12:15', 10));
    const dupOrder = await h3.get('/orders/dup-order');
    assert.equal(dupOrder.metering.readings.find((r: { receipt: string }) => r.receipt === 'h1-copy').state,
        'duplicate');
    assert.equal(dupOrder.reconciliation.fragments[0].status, 'matched');
});

test('到期仍无法核对的片段由办事员按上限和记录结论收尾，回单注明每段依据', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, dualRequest());
    await startService(h);
    // 前 15 分钟双方一致；后 15 分钟设备缺报。
    await h.send('/orders/dual/readings', supplier, sourced('h1', 'hall', '12:00', '12:15', 10));
    await h.send('/orders/dual/readings', supplier, sourced('d1', 'device', '12:00', '12:15', 10));
    await h.send('/orders/dual/readings', supplier, sourced('h2', 'hall', '12:15', '12:30', 6));
    // 期限未到不允许人工收尾。
    h.time('12:45');
    await h.fail('/orders/dual/reconciliation-conclusion', dispatcher, {
        id: 'c1', ...requestWindow('12:15', '12:30'), unitMinutes: 6, reason: '按机房记录与约定上限认定',
    }, 409, 'reconciliation_open');
    // 供应商和财务都不能下结论。
    h.time('13:00');
    await h.fail('/orders/dual/reconciliation-conclusion', supplier, {
        id: 'c1', ...requestWindow('12:15', '12:30'), unitMinutes: 6, reason: 'x',
    }, 403, 'forbidden');
    h.time(fullClockFor('12:30', 24 * 60));
    const conclusion = await h.send('/orders/dual/reconciliation-conclusion', dispatcher, {
        id: 'c1', ...requestWindow('12:15', '12:30'), unitMinutes: 6, reason: '按机房记录与约定上限认定',
    });
    assert.equal(conclusion.result.status, 'awaiting_usage');
    const billed = await h.send('/orders/dual/invoice', finance, { receipt: 'bill' });
    assert.equal(billed.result.invoice.usage, 16);
    assert.deepEqual(billed.result.invoice.lines, [
        { start: stamp('12:00'), end: stamp('12:15'), basis: 'reported', unitMinutes: 10,
            hallReceipts: ['h1'], deviceReceipts: ['d1'] },
        { start: stamp('12:15'), end: stamp('12:30'), basis: 'concluded', unitMinutes: 6,
            hallReceipts: [], deviceReceipts: [], conclusionId: 'c1', reason: '按机房记录与约定上限认定' },
    ]);
});

test('已结订单收到迟到回报时区分重复、冲突与填白，不重开回单也不吞掉相邻空白', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, dualRequest());
    await startService(h);
    await h.send('/orders/dual/readings', supplier, sourced('h1', 'hall', '12:00', '12:15', 10));
    await h.send('/orders/dual/readings', supplier, sourced('d1', 'device', '12:00', '12:15', 10));
    h.time(fullClockFor('12:30', 24 * 60));
    // 第二段用人工结论收尾并出账。
    await h.send('/orders/dual/reconciliation-conclusion', dispatcher, {
        id: 'c1', ...requestWindow('12:15', '12:30'), unitMinutes: 6, reason: '按约定上限认定',
    });
    await h.send('/orders/dual/invoice', finance, { receipt: 'bill' });
    const revisionBefore = (await h.get('/orders/dual')).invoice ? true : false;
    assert.equal(revisionBefore, true);
    // 与已付区间一致的迟到回报：重复，不改账。
    const duplicate = await h.send('/orders/dual/readings', supplier,
        sourced('d1-late', 'device', '12:00', '12:15', 10));
    assert.equal(duplicate.result.late.classification, 'duplicate');
    // 与已付区间冲突的迟到回报：冲突，保留事实但回单不变。
    const conflict = await h.send('/orders/dual/readings', supplier,
        sourced('d1-other', 'device', '12:00', '12:15', 14));
    assert.equal(conflict.result.late.classification, 'conflict');
    // 落在结论区间的后补材料：填上原空白，同样不重开已出账事实。
    const fill = await h.send('/orders/dual/readings', supplier,
        sourced('d2-late', 'device', '12:15', '12:30', 6));
    assert.equal(fill.result.late.classification, 'gap_fill');
    const invoice = await h.get('/invoices/bill');
    assert.equal(invoice.invoice.receipt, 'bill');
    assert.equal(invoice.invoice.total, 42);
    assert.deepEqual(invoice.lateReadings.map((r: { classification: string }) => r.classification),
        ['duplicate', 'conflict', 'gap_fill']);
    assert.deepEqual(fill.result.late.segments, [{
        start: stamp('12:15'), end: stamp('12:30'), classification: 'gap_fill',
    }]);
    // 迟到回报不允许覆盖服务窗口之外，也不改变订单已结状态。
    await h.fail('/orders/dual/readings', supplier,
        sourced('outside', 'device', '12:30', '12:40', 1), 422, 'outside_usage');
    const settled = await h.get('/orders/dual');
    assert.equal(settled.status, 'settled');
});

test('故障关闭的双来源订单同样进入待补核对，补齐核对后免办理费按实结单', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, dualRequest());
    h.time('12:00');
    await h.send('/orders/dual/activate', supplier, {});
    h.time('12:10');
    await h.send('/pools/pool/incidents', supplier, {
        id: 'incident', title: '机柜断电', observed: at('12:10'),
    });
    const closed = await h.send('/orders/dual/close-fault', dispatcher, { incidentId: 'incident' });
    assert.equal(closed.result.status, 'reconciliation_pending');
    assert.equal(closed.result.outcome, 'fault');
    assert.equal(closed.result.reconcileDueAt, stamp('12:10') + 24 * 60);
    const pending = await h.get('/operations/pending');
    assert.equal(pending.needsReconciliation[0].id, 'dual');
    // 资金承诺仍在，故障订单不能在核对完成前出账。
    const wallet = await h.get('/wallets/studio');
    assert.equal(wallet.wallet.held, 130);
    await h.fail('/orders/dual/invoice', finance, { receipt: 'bill' }, 409, 'usage_unreconciled');
    // 双方回报补齐后按实结，故障免办理费。
    await h.send('/orders/dual/readings', supplier, sourced('h1', 'hall', '12:00', '12:10', 7));
    await h.send('/orders/dual/readings', supplier, sourced('d1', 'device', '12:00', '12:10', 7));
    const billed = await h.send('/orders/dual/invoice', finance, { receipt: 'bill' });
    assert.equal(billed.result.invoice.fee, 0);
    assert.equal(billed.result.invoice.usage, 7);
    assert.equal(billed.result.invoice.total, 14);
});

test('机房单一来源订单沿用原合同：拒收设备回报、重叠即拒、缺报不能结单', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, request('legacy'));
    await startService(h, 'legacy');
    await h.send('/orders/legacy/readings', supplier, reading('h1', '12:00', '12:15', 10));
    await h.fail('/orders/legacy/readings', supplier,
        sourced('d1', 'device', '12:15', '12:30', 10), 422, 'source_not_accepted');
    await h.fail('/orders/legacy/readings', supplier,
        reading('h2', '12:10', '12:20', 4), 409, 'overlap');
    await h.fail('/orders/legacy/invoice', finance, { receipt: 'bill' }, 409, 'usage_incomplete');
    const order = await h.get('/orders/legacy');
    assert.equal(order.metering.meteringMode, 'single');
    assert.equal(order.reconciliation, undefined);
    // 期限过后也不能对单一来源订单下人工结论。
    h.time(fullClockFor('12:30', 25 * 60));
    await h.fail('/orders/legacy/reconciliation-conclusion', dispatcher, {
        id: 'c1', ...requestWindow('12:15', '12:30'), unitMinutes: 5, reason: 'x',
    }, 409, 'single_source_order');
});

test('待补核对清单按来源指出缺报方，批量回报同样支持双来源与全成全退', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, dualRequest());
    await startService(h);
    await h.send('/meter-reports', supplier, { entries: [
        { orderId: 'dual', ...sourced('h1', 'hall', '12:00', '12:15', 10) },
    ] });
    const missing = await h.get('/meter-reports/missing', supplier);
    assert.equal(missing[0].orderId, 'dual');
    assert.deepEqual(missing[0].missing, [{ start: stamp('12:00'), end: stamp('12:30') }]);
    assert.deepEqual(missing[0].sources, ['device']);
    // 批内出现无效项时整批退回，不留下部分事实。
    const bad = { entries: [
        { orderId: 'dual', ...sourced('d1', 'device', '12:00', '12:15', 10) },
        { orderId: 'dual', ...sourced('bad', 'device', '12:30', '12:40', 1) },
    ] };
    await h.fail('/meter-reports', supplier, bad, 422, 'outside_usage');
    const order = await h.get('/orders/dual');
    assert.equal(order.metering.readings.some((r: { receipt: string }) => r.receipt === 'd1'), false);
    // 同编号回执在两个来源下各自独立，不被当作重复。
    const ok = await h.send('/meter-reports', supplier, { entries: [
        { orderId: 'dual', ...sourced('same-no', 'hall', '12:15', '12:30', 8) },
        { orderId: 'dual', ...sourced('same-no', 'device', '12:00', '12:15', 10) },
        { orderId: 'dual', ...sourced('d2', 'device', '12:15', '12:30', 8) },
    ] });
    assert.equal(ok.result.readings.length, 3);
    const ready = await h.get('/orders/dual');
    assert.equal(ready.status, 'awaiting_usage');
});

function requestWindow(start: string, end: string) {
    return { start: at(start), end: at(end) };
}

function clockFor(base: string, plusMinutes: number): string {
    const total = stamp(base) + plusMinutes;
    const date = new Date(total * 60_000);
    // h.time 期望 'HH:MM'，辅助仅在同一天内推进时使用；跨天用完整 UTC 字符串。
    const iso = date.toISOString();
    return iso.slice(11, 16);
}

function fullClockFor(base: string, plusMinutes: number): string {
    const total = stamp(base) + plusMinutes;
    return new Date(total * 60_000).toISOString().replace('.000Z', 'Z');
}

// 保持 queryWindow 被引用，便于后续按日期窗对账扩展。
void queryWindow;
