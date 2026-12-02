import assert from 'node:assert/strict';
import test from 'node:test';
import { at, alternate, book, connect, dispatcher, finance, other, queryWindow, rate, request,
    seed, stamp, supplier, tenant, window } from './support.js';

test('并发占位只产生一份报价，届期释放后半开时段仍可相接', async t => {
    const h = await connect(t);
    await seed(h, 1);
    const races = await Promise.all([
        h.post('/quotes', tenant, { ...request('alpha'), timeout: 30 }),
        h.post('/quotes', tenant, { ...request('beta'), timeout: 30 }),
    ]);
    assert.deepEqual(races.map(result => result.status).sort(), [200, 409]);
    const loser = races.find(result => result.status === 409);
    assert.equal(loser?.json.code, 'capacity');
    const winner = races.find(result => result.status === 200)?.json.result.id;
    const booked = await h.get('/pools/pool/forecast' + queryWindow('11:00', '13:30'));
    assert.deepEqual(booked.segments.map((s: { held: number }) => s.held), [0, 1, 0]);
    h.time('09:30');
    assert.equal((await h.get('/quotes/' + winner)).effectivePhase, 'expired');
    await h.fail('/quotes/' + winner + '/confirm', tenant, {}, 409, 'offer_inactive');
    const sweep = await h.send('/operations/expire', dispatcher, {});
    assert.deepEqual(sweep.result.expired, [winner]);
    await book(h, request('replacement'));
    await book(h, request('back-to-back', 'pool', '13:00', '14:00'));
    assert.equal((await h.get('/wallets/studio')).wallet.held, 260);
});

test('同一账户并发确认重新查预留金额，失败保留报价和库存', async t => {
    const h = await connect(t);
    await seed(h, 2, 200);
    await h.send('/quotes', tenant, request('first'));
    await h.send('/quotes', tenant, request('second'));
    const results = await Promise.all([
        h.post('/quotes/first/confirm', tenant, {}),
        h.post('/quotes/second/confirm', tenant, {}),
    ]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    const which = results[0].status === 200 ? 'second' : 'first';
    assert.equal(results.find(result => result.status === 409)?.json.code, 'insufficient_credit');
    assert.equal((await h.get('/quotes/' + which, tenant)).phase, 'offered');
    const forecast = await h.get('/pools/pool/forecast' + queryWindow('12:00','13:00'));
    assert.equal(forecast.segments[0].booked, 1);
    assert.equal(forecast.segments[0].held, 1);
    assert.equal((await h.get('/wallets/studio', tenant)).wallet.available, 70);
    await h.send('/wallets/studio/credit', finance, { payment: 'credit2', amount: 130 });
    await h.send('/quotes/' + which + '/confirm', tenant, {});
    assert.equal((await h.get('/orders', tenant)).orders.length, 2);
    assert.equal((await h.get('/wallets/studio')).wallet.held, 260);
});

test('替换价目后旧报价仍兑现原价格，地区券必须覆盖完整租期', async t => {
    const h = await connect(t);
    await seed(h);
    await h.send('/vouchers', finance, { id: 'grant', tenant: tenant.id, region: 'east', expiresAt: at('13:00'), amount: 25 });
    await h.fail('/quotes', tenant, { ...request('late', 'pool', '13:00', '14:00'), voucherId: 'grant' }, 409, 'voucher_ineligible');
    await h.send('/quotes', tenant, { ...request('old'), voucherId: 'grant' });
    await h.send('/pools/pool/tariffs/price/withdraw', supplier, {});
    await h.send('/pools/pool/tariffs', supplier, { ...rate('new'), unitRate: 4 });
    await h.send('/quotes', tenant, request('new'));
    assert.equal((await h.get('/quotes/new')).price.ceiling, 250);
    const accepted = await h.send('/quotes/old/confirm', tenant, {});
    assert.equal(accepted.result.order.price.unitRate, 2);
    assert.equal(accepted.result.commitment.voucherHold, 25);
    assert.equal(accepted.result.commitment.walletHold, 105);
    await h.send('/vouchers/grant/revoke', finance, {});
    await h.send('/orders/old/close-service', tenant, {});
    const closed = await h.send('/orders/old/invoice', finance, { receipt: 'cancelled' });
    assert.equal(closed.result.invoice.total, 3);
    assert.equal(closed.result.invoice.voucher, 3);
    const finances = await h.get('/wallets/studio', tenant);
    assert.equal(finances.vouchers[0].available, 0);
    assert.equal(finances.vouchers[0].reserved, 0);
    assert.deepEqual(finances.problems, []);
});

test('维护只撤未签报价，拒绝重叠的正式库存，取消维护也不会恢复旧承诺', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h, request('sold', 'pool', '11:00', '12:00'));
    await h.send('/quotes', tenant, request('held'));
    await h.fail('/pools/pool/maintenance', supplier, { id: 'block', reason: '检修', ...window('11:45','12:30') }, 409, 'maintenance_promised');
    assert.equal((await h.get('/quotes/held')).phase, 'offered');
    const blocked = await h.send('/pools/pool/maintenance', supplier, { id: 'block', reason: '检修', ...window('12:00','12:30') });
    assert.deepEqual(blocked.result.withdrawn, ['held']);
    assert.equal((await h.get('/quotes/held')).phase, 'voided');
    await h.fail('/quotes', tenant, request('another'), 409, 'capacity');
    const load = await h.get('/pools/pool/forecast' + queryWindow('11:00', '13:00'), supplier);
    assert.equal(load.segments.find((s: { start: number }) => s.start === stamp('12:00')).cause, 'maintenance');
    await h.send('/pools/pool/maintenance/block/clear', supplier, {});
    assert.equal((await h.get('/quotes/held')).phase, 'voided');
    const resume = await h.send('/quotes', tenant, request('another'));
    assert.equal(resume.result.phase, 'offered');
    assert.equal((await h.get('/orders/sold')).status, 'reserved');
});

test('市场推荐跳过无法连续租用的区间和不适用券的资源池', async t => {
    const h = await connect(t);
    await seed(h, 1);
    await h.send('/pools', dispatcher, { id: 'west', supplier: alternate.id, region: 'west', profile: 'render-small', capacity: 1 });
    await h.send('/pools/west/tariffs', alternate, { ...rate('west-rate'), unitRate: 1 });
    await h.send('/vouchers', finance, { id: 'east-grant', tenant: tenant.id, region: 'east', expiresAt: at('14:00'), amount: 25 });
    await book(h, request('filled', 'pool', '10:00', '11:00'));
    const params = queryWindow('10:00','14:00') + '&profile=render-small&minutes=60&voucher=east-grant';
    const alternatives = await h.get('/market/alternatives' + params, tenant);
    assert.equal(alternatives.options[0].start, stamp('11:00'));
    assert.equal(alternatives.options[0].poolId, 'pool');
    assert.equal(alternatives.options[0].voucherHold, 25);
    assert.equal(alternatives.options[0].walletHold, 105);
    assert.deepEqual(alternatives.rejected, [{ poolId: 'west', causes: ['voucher_ineligible'] }]);
    const market = await h.get('/market' + queryWindow('10:00','11:00') + '&profile=render-small');
    assert.deepEqual(market.map((r: { id: string }) => r.id), ['west']);
    const member = await h.post('/quotes/filled/confirm', other, {});
    assert.equal(member.status, 403);
    assert.deepEqual(h.errors, []);
});

test('缩容不能覆盖未来承诺，停止接单撤回临时报价且保留已经预订的租用', async t => {
    const h = await connect(t);
    await seed(h, 3);
    await book(h, { ...request('sold'), units: 2 });
    await h.send('/quotes', tenant, request('held'));
    await h.fail('/pools/pool/capacity', supplier, { capacity: 2 }, 409, 'capacity_promised');
    const change = await h.send('/pools/pool/state', supplier, { state: 'draining' });
    assert.deepEqual(change.result.withdrawn, ['held']);
    const cap = await h.send('/pools/pool/capacity', supplier, { capacity: 2 });
    assert.equal(cap.result.capacity, 2);
    await h.fail('/quotes', tenant, request('blocked'), 409, 'capacity');
    h.time('12:00');
    const started = await h.send('/orders/sold/activate', supplier, {});
    assert.equal(started.result.status, 'running');
    assert.equal((await h.get('/pools/pool/forecast' + queryWindow('12:00','13:00'))).segments[0].sellable, 0);
});

test('前后价目都有效时不能给跨界窗口做单一报价，推荐能找到下一可订窗口', async t => {
    const h = await connect(t);
    await seed(h);
    await h.send('/pools/pool/tariffs/price/withdraw', supplier, {});
    await h.send('/pools/pool/tariffs', supplier, rate('early','09:00','12:00'));
    await h.fail('/pools/pool/tariffs', supplier, rate('conflict','11:00','14:00'),409,'tariff_overlap');
    await h.send('/pools/pool/tariffs', supplier, { ...rate('late','12:00','15:00'), unitRate: 3 });
    const spanning = window('11:45','12:15');
    await h.fail('/quotes', tenant, { ...request('spanning'), ...spanning },409,'no_complete_rate');
    const result = await h.get('/market/alternatives' + queryWindow('11:45','13:00') + '&profile=render-small&minutes=30', tenant);
    assert.equal(result.options.length, 1);
    assert.equal(result.options[0].start, stamp('12:00'));
    assert.equal(result.options[0].ceiling, 100);
    const quote = await h.send('/quotes', tenant, request('on-boundary','pool','12:00','12:30'));
    assert.equal(quote.result.price.tariffId,'late');
    assert.equal(quote.result.price.ceiling,100);
});

test('撤回权限与支付状态在库存发布后独立核验', async t => {
    const h = await connect(t);
    await seed(h,1, 500);
    await h.send('/vouchers', finance, { id:'grant',tenant:tenant.id,region:'east',expiresAt:at('18:00'),amount:150 });
    await h.send('/quotes', tenant, { ...request('held'), voucherId:'grant' });
    await h.send('/vouchers/grant/revoke', finance, {});
    await h.fail('/quotes/held/confirm', tenant, {},409,'voucher_ineligible');
    assert.equal((await h.get('/quotes/held')).phase,'offered');
    assert.equal((await h.get('/wallets/studio')).wallet.held,0);
    await h.fail('/quotes/held/cancel', other, {reason:'测试可见性'},403,'forbidden');
    await h.send('/quotes/held/cancel', tenant, {reason:'改用现金'});
    const ordinary = await book(h,request('ordinary'));
    assert.equal(ordinary.result.commitment.walletHold,130);
    assert.equal(ordinary.result.commitment.voucherHold,0);
});
