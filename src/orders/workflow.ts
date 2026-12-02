import { conflict, lookup, type Minute } from '../core.js';
import * as inventory from '../inventory/pools.js';
import { activeIncident, type Incident } from '../inventory/incidents.js';
import * as tariffs from '../billing/tariffs.js';
import * as accounts from '../billing/ledger.js';
import * as usage from '../metering/usage.js';
import * as deals from './contracts.js';
import type { State } from '../store.js';

export function quote(state: State, input: deals.Request, now: Minute) {
    const pool = inventory.getPool(state.inventory, input.poolId);
    if (activeIncident(state, pool.id)) {
        conflict('pool_fault', '资源池因故障暂不接单');
    }
    const price = tariffs.priceFor(state.tariffs, pool.id, input, input.units);
    accounts.affordability(state.ledger, input.tenant, pool.region, input.end, price.ceiling, now, input.voucherId);
    const offer = deals.recordQuote(state.quotes, input, price, {
        supplier: pool.supplier, region: pool.region, profile: pool.profile,
    }, now);
    inventory.offer(state.inventory, {
        id: offer.id, poolId: offer.poolId, start: offer.start, end: offer.end,
        units: offer.units, expiresAt: offer.expiresAt,
    }, now);
    return offer;
}

export function confirm(state: State, offer: deals.Offer, now: Minute) {
    deals.requireLive(offer, now);
    inventory.book(state.inventory, offer.id, now);
    const commitment = accounts.reserve(state.ledger, offer.id, offer.tenant, offer.region,
        offer.end, offer.price.ceiling, now, offer.voucherId);
    const order = deals.sign(state.orders, offer, now);
    return { order, commitment };
}

export function discardQuote(state: State, offer: deals.Offer, cause: string, now: Minute) {
    deals.voidOffer(offer, now, cause);
    inventory.release(state.inventory, offer.id, now, offer.reason ?? cause);
    return offer;
}

export function retireOffers(state: State, ids: string[], cause: string, now: Minute): string[] {
    return ids.map(id => discardQuote(state, deals.quoteById(state.quotes, id), cause, now).id);
}

export function expirySweep(state: State, now: Minute) {
    const expired = Object.values(state.quotes)
        .filter(offer => offer.phase === 'offered' && offer.expiresAt <= now);
    return expired.map(offer => discardQuote(state, offer, '报价届期', now).id).sort();
}

export function activate(state: State, order: deals.Order, now: Minute) {
    if (activeIncident(state, order.poolId)) {
        conflict('pool_fault', '资源池故障尚未恢复，暂不能开始租用');
    }
    deals.enter(order, now);
    state.meters[order.id] = usage.start(order.id, order.supplier, order.units, now);
    return order;
}

export function terminate(state: State, order: deals.Order, now: Minute) {
    if (order.status === 'running') {
        deals.finish(order, now);
        usage.stop(lookup(state.meters, order.id, '计量记录'), order.effectiveEnd!);
    } else {
        deals.cancel(order, now);
    }
    inventory.release(state.inventory, order.id, now, order.outcome!);
    return order;
}

export function terminateForFault(state: State, order: deals.Order, incident: Incident, now: Minute) {
    const meter = state.meters[order.id];
    if (meter) {
        const cutoff = Math.max(meter.startedAt, Math.min(order.end, incident.observed));
        usage.stop(meter, cutoff);
        order.effectiveEnd = cutoff;
    } else {
        order.effectiveEnd = Math.min(now, order.end);
    }
    order.incidentId = incident.id;
    order.status = 'awaiting_usage';
    order.outcome = 'fault';
    inventory.release(state.inventory, order.id, now, '资源池故障');
    return order;
}

export function invoice(state: State, order: deals.Order, receipt: string, now: Minute) {
    const outcome = order.outcome;
    if (order.status !== 'awaiting_usage' || !outcome) {
        conflict('order_not_invoiceable', '订单尚未达到可结算状态');
    }
    const meter = state.meters[order.id];
    const totalUsage = meter ? usage.seal(meter, now) : 0;
    const { fee, metered, total } = tariffs.charge(order.price, totalUsage, outcome);
    const charge = accounts.reconcile(state.ledger, order.id, receipt, total, now);
    return deals.close(order, {
        receipt, at: now, usage: totalUsage, rate: order.price.unitRate,
        fee, metered, total, voucher: charge.voucherPaid!, wallet: charge.walletPaid!,
    });
}
