import { absent, allow, owns, type Actor, type Minute } from '../core.js';
import { getAllocation, getPool } from '../inventory/pools.js';
import { quoteById, orderById, viewOffer, type Order } from './contracts.js';
import { summary, dualSummary } from '../metering/usage.js';
import * as workflow from './workflow.js';
import type { State } from '../store.js';

function access(actor: Actor, tenant: string, supplier: string): void {
    if (actor.role === 'tenant') {
        owns(actor, 'tenant', tenant);
    } else if (actor.role === 'supplier') {
        owns(actor, 'supplier', supplier);
    } else {
        allow(actor, 'dispatcher', 'finance');
    }
}

export function quoteView(state: State, id: string, actor: Actor, now: Minute) {
    const offer = quoteById(state.quotes, id);
    access(actor, offer.tenant, offer.supplier);
    return { ...viewOffer(offer, now), meteringMode: offer.dualMetering ? 'dual' : 'single' };
}

export function orderView(state: State, id: string, actor: Actor) {
    const order = orderById(state.orders, id);
    access(actor, order.tenant, order.supplier);
    const meter = state.meters[id];
    return {
        ...order,
        allocation: getAllocation(state.inventory, order.id),
        metering: meter && summary(meter, order.end),
        reconciliation: workflow.meterView(state, order),
        commitment: actor.role !== 'supplier' ? state.ledger.commitments[id] : undefined,
    };
}

export function invoiceView(state: State, receipt: string, actor: Actor) {
    const id = state.ledger.receipts[receipt];
    if (!id) {
        absent('receipt_missing', '没有查到结算回执');
    }
    const record = orderById(state.orders, id);
    access(actor, record.tenant, record.supplier);
    const meter = state.meters[id];
    const pool = getPool(state.inventory, record.poolId);
    return {
        orderId: id,
        tenant: record.tenant,
        provider: { id: record.supplier, poolId: pool.id, region: record.region },
        price: record.price,
        outcome: record.outcome,
        billedWindow: record.effectiveStart === undefined ? null : {
            start: record.effectiveStart,
            end: record.effectiveEnd,
        },
        meterReceipts: meter?.readings.map(r => r.receipt) ?? [],
        meterSources: meter ? [...new Set(meter.readings.map(r => r.source))].sort() : [],
        invoice: record.invoice,
        lateReadings: meter?.lateReadings ?? [],
        commitment: actor.role !== 'supplier' ? state.ledger.commitments[id] : undefined,
    };
}

export function allOrders(state: State, actor: Actor, status?: Order['status'], after?: string, limit = 30) {
    const ordered = Object.values(state.orders)
        .filter(item => (actor.role !== 'tenant' || actor.id === item.tenant)
            && (actor.role !== 'supplier' || actor.id === item.supplier)
            && (!status || status === item.status) && (!after || item.id > after))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        .slice(0, limit + 1);
    const visible = ordered.slice(0, limit);
    return { orders: visible, next: ordered.length > limit ? visible.at(-1)?.id : null };
}

export function pending(state: State, now: number, supplier?: string) {
    const unused = [];
    const live = [];
    const needsUse = [];
    const needsReconciliation = [];
    const readyForBill = [];
    for (const order of Object.values(state.orders).sort((a, b) => a.end - b.end || a.id.localeCompare(b.id))) {
        if (supplier && supplier !== order.supplier) {
            continue;
        }
        if (order.status === 'reserved') {
            if (now >= order.end) {
                unused.push({ id: order.id, end: order.end });
            }
            continue;
        }
        if (order.status === 'running') {
            live.push({ id: order.id, lastMinute: order.end, overdue: order.end <= now });
            continue;
        }
        if (order.status === 'reconciliation_pending') {
            const meter = state.meters[order.id];
            const view = meter && dualSummary(meter, order);
            needsReconciliation.push({
                id: order.id, supplier: order.supplier,
                unresolved: view?.unresolved ?? [],
                reconcileDueAt: order.reconcileDueAt,
                overdue: (order.reconcileDueAt ?? Number.MAX_SAFE_INTEGER) <= now,
            });
            continue;
        }
        if (order.status !== 'awaiting_usage') {
            continue;
        }
        const meter = state.meters[order.id];
        if (meter && meter.meteringMode === 'dual' && meter.stoppedAt !== undefined) {
            const view = dualSummary(meter, order);
            if (view.unresolved.length) {
                needsReconciliation.push({
                    id: order.id, supplier: order.supplier, unresolved: view.unresolved,
                    reconcileDueAt: order.reconcileDueAt,
                    overdue: (order.reconcileDueAt ?? Number.MAX_SAFE_INTEGER) <= now,
                });
            } else {
                readyForBill.push({ id: order.id, outcome: order.outcome, supplier: order.supplier });
            }
            continue;
        }
        const view = meter && summary(meter, order.end);
        if (view?.gaps.length) {
            needsUse.push({ id: order.id, gaps: view.gaps, supplier: order.supplier });
        } else {
            readyForBill.push({ id: order.id, outcome: order.outcome, supplier: order.supplier });
        }
    }
    return { unused, live, needsUse, needsReconciliation, readyForBill };
}
