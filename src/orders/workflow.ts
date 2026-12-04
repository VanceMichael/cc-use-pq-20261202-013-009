import { conflict, lookup, type Minute } from '../core.js';
import * as inventory from '../inventory/pools.js';
import { activeIncident, type Incident } from '../inventory/incidents.js';
import * as tariffs from '../billing/tariffs.js';
import * as accounts from '../billing/ledger.js';
import * as usage from '../metering/usage.js';
import { reconciliationGraceMinutes } from '../metering/usage.js';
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
    state.meters[order.id] = usage.start(order.id, order.supplier, order.units, now, order.meteringMode);
    return order;
}

export function terminate(state: State, order: deals.Order, now: Minute) {
    if (order.status === 'running') {
        deals.finish(order, now);
        const meter = lookup(state.meters, order.id, '计量记录');
        usage.stop(meter, order.effectiveEnd!);
        if (order.meteringMode === 'dual') {
            order.reconcileDueAt = order.effectiveEnd! + reconciliationGraceMinutes;
            usage.syncOrderStatus(order, meter);
        }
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
        if (order.meteringMode === 'dual') {
            order.reconcileDueAt = cutoff + reconciliationGraceMinutes;
        }
    } else {
        order.effectiveEnd = Math.min(now, order.end);
    }
    order.incidentId = incident.id;
    order.outcome = 'fault';
    order.status = 'awaiting_usage';
    if (meter) {
        usage.syncOrderStatus(order, meter);
    }
    inventory.release(state.inventory, order.id, now, '资源池故障');
    return order;
}

export function invoice(state: State, order: deals.Order, receipt: string, now: Minute) {
    const outcome = order.outcome;
    if (!outcome) {
        conflict('order_not_invoiceable', '订单尚未达到可结算状态');
    }
    const meter = state.meters[order.id];
    if (order.meteringMode === 'dual' && meter && meter.stoppedAt !== undefined) {
        if (order.status !== 'awaiting_usage' && order.status !== 'reconciliation_pending') {
            conflict('order_not_invoiceable', '订单尚未达到可结算状态');
        }
        return settleDual(state, order, meter, receipt, now, outcome);
    }
    if (order.status !== 'awaiting_usage') {
        conflict('order_not_invoiceable', '订单尚未达到可结算状态');
    }
    const totalUsage = meter ? usage.seal(meter, now) : 0;
    const { fee, metered, total } = tariffs.charge(order.price, totalUsage, outcome);
    const charge = accounts.reconcile(state.ledger, order.id, receipt, total, now);
    return deals.close(order, {
        receipt, at: now, usage: totalUsage, rate: order.price.unitRate,
        fee, metered, total, voucher: charge.voucherPaid!, wallet: charge.walletPaid!,
    });
}

function settleDual(state: State, order: deals.Order, meter: usage.Meter, receipt: string,
    now: Minute, outcome: NonNullable<deals.Order['outcome']>) {
    const result = usage.sealDual(meter, now);
    const totalUsage = result.matchedUsage + result.concludedUsage;
    const { fee, metered, total } = tariffs.charge(order.price, totalUsage, outcome);
    const charge = accounts.reconcile(state.ledger, order.id, receipt, total, now);
    const lines: deals.InvoiceLine[] = result.billable.map(line => ({ ...line }));
    return deals.close(order, {
        receipt, at: now, usage: totalUsage, rate: order.price.unitRate,
        fee, metered, total, voucher: charge.voucherPaid!, wallet: charge.walletPaid!, lines,
    });
}

export function concludeUsage(state: State, order: deals.Order, input: {
    id: string; start: Minute; end: Minute; unitMinutes: number; reason: string;
}, now: Minute) {
    const meter = lookup(state.meters, order.id, '计量记录');
    if (order.meteringMode !== 'dual') {
        conflict('single_source_order', '机房单一来源订单按原合同办理，不需要人工核对结论');
    }
    if (order.status !== 'reconciliation_pending') {
        conflict('order_not_pending', '只有待补核对中的订单可以登记人工结论');
    }
    const conclusion = usage.addConclusion(meter, input, now, order.reconcileDueAt!);
    usage.syncOrderStatus(order, meter);
    return {
        conclusion,
        status: order.status,
        reconciliation: usage.dualSummary(meter, order),
    };
}

export function meterView(state: State, order: deals.Order) {
    const meter = state.meters[order.id];
    if (!meter) {
        return undefined;
    }
    if (meter.meteringMode !== 'dual' || meter.stoppedAt === undefined) {
        return undefined;
    }
    return { ...usage.dualSummary(meter, order), status: order.status };
}

export function refreshAfterReading(order: deals.Order, meter: usage.Meter | undefined): void {
    if (order.meteringMode === 'dual') {
        usage.syncOrderStatus(order, meter);
    }
}
