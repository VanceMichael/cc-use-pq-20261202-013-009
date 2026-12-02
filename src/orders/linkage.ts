import { allow, owns, type Actor } from '../core.js';
import type { State } from '../store.js';
import { summary } from '../metering/usage.js';

export function orderEvents(state: State, actor: Actor, id: string) {
    const quote = state.quotes[id];
    const order = state.orders[id];
    if (actor.role === 'tenant') {
        owns(actor, 'tenant', quote.tenant);
    } else if (actor.role === 'supplier') {
        owns(actor, 'supplier', quote.supplier);
    } else {
        allow(actor, 'dispatcher', 'finance');
    }
    const currentUsage = state.meters[id] && summary(state.meters[id], quote.end);
    const events = [
        { at: quote.createdAt, event: 'quote_issued', pool: quote.poolId, rate: quote.price.tariffId },
    ];
    const entries: Record<string, unknown>[] = [...events];
    if (quote.phase === 'voided' || quote.phase === 'expired') {
        entries.push({ at: state.inventory.allocations[id].closedAt, event: 'quote_closed', reason: quote.reason });
    }
    if (order) {
        entries.push({ at: order.confirmedAt, event: 'accepted', ceiling: order.price.ceiling });
        if (order.effectiveStart !== undefined) {
            entries.push({ at: order.effectiveStart, event: 'service_started' });
        }
        for (const reading of currentUsage?.readings ?? []) {
            entries.push({ at: reading.receivedAt, event: 'usage_received', start: reading.start,
                end: reading.end, receipt: reading.receipt, units: reading.unitMinutes });
        }
        if (order.effectiveEnd !== undefined) {
            entries.push({ at: state.inventory.allocations[id].closedAt, event: 'service_closed',
                endedAt: order.effectiveEnd, outcome: order.outcome, incident: order.incidentId });
        }
        if (order.invoice) {
            entries.push({ at: order.invoice.at, event: 'settled',
                receipt: order.invoice.receipt, amount: order.invoice.total });
        }
    }
    return entries.sort((a, b) => Number(a.at) - Number(b.at));
}
