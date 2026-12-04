import { conflict, invalid, lookup, type Minute, type Window } from '../core.js';
import { receive, summary, dualSummary, syncOrderStatus, type Reading, type ReadingSource } from './usage.js';
import { orderById } from '../orders/contracts.js';
import type { State } from '../store.js';

export interface SupplyEntry {
    orderId: string;
    receipt: string;
    start: Minute;
    end: Minute;
    unitMinutes: number;
    source: ReadingSource;
}

export function ingest(state: State, supplier: string, entries: SupplyEntry[], now: Minute) {
    const readings: { orderId: string; reading: Reading; replayed: boolean; late?: unknown }[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
        const { orderId, ...input } = entry;
        const key = orderId + '/' + input.source + '/' + input.receipt;
        if (seen.has(key)) {
            invalid('duplicate_batch_entry', '同一批计量不能重复列出同一订单同一来源的同一回执');
        }
        seen.add(key);
        const order = orderById(state.orders, orderId);
        if (order.supplier !== supplier) {
            conflict('foreign_meter', '批量计量只能涉及该供应商自己的订单');
        }
        const meter = lookup(state.meters, orderId, '计量记录');
        const found = meter.readings.some(item => item.receipt === input.receipt && item.source === input.source)
            || meter.lateReadings.some(item => item.receipt === input.receipt && item.source === input.source);
        const outcome = receive(meter, input, order.end, now);
        readings.push({ orderId, reading: outcome.reading, replayed: found, late: outcome.late });
    }
    const meterIds = [...new Set(entries.map(item => item.orderId))].sort();
    for (const id of meterIds) {
        syncOrderStatus(state.orders[id], state.meters[id]);
    }
    const meters = meterIds.map(id => {
        const meter = state.meters[id];
        const order = state.orders[id];
        if (meter.meteringMode === 'dual' && meter.stoppedAt !== undefined) {
            const view = dualSummary(meter, order);
            return {
                id, unresolved: view.unresolved, unitMinutes: view.matchedUsage + view.concludedUsage,
                isClosed: meter.stoppedAt !== undefined, status: order.status,
            };
        }
        const view = summary(meter, order.end);
        return { id, gaps: view.gaps, unitMinutes: view.provisionalTotal, isClosed: meter.stoppedAt !== undefined };
    });
    return { readings, meters };
}

export function reception(state: State, supplier: string, before: Minute) {
    const pending = [];
    for (const meter of Object.values(state.meters)) {
        if (meter.supplier !== supplier || meter.sealedAt !== undefined) {
            continue;
        }
        const order = orderById(state.orders, meter.orderId);
        const endedThrough = Math.min(meter.stoppedAt ?? order.end, before);
        if (endedThrough <= meter.startedAt) {
            continue;
        }
        if (meter.meteringMode === 'dual' && meter.stoppedAt !== undefined) {
            const view = dualSummary(meter, order);
            const missing = view.unresolved.filter(gap => gap.start < endedThrough)
                .map(gap => ({ start: gap.start, end: Math.min(gap.end, endedThrough) }));
            if (missing.length) {
                pending.push({
                    orderId: order.id, missing, windowEnded: true,
                    reconcileDueAt: order.reconcileDueAt, sources: missingSources(meter, missing),
                });
            }
            continue;
        }
        const view = summary(meter, order.end);
        const missing = view.gaps.filter(gap => gap.start < endedThrough)
            .map(gap => ({ start: gap.start, end: Math.min(gap.end, endedThrough) }));
        if (missing.length) {
            pending.push({ orderId: order.id, missing, windowEnded: meter.stoppedAt !== undefined });
        }
    }
    return pending.sort((a, b) => a.missing[0].start - b.missing[0].start || a.orderId.localeCompare(b.orderId));
}

function missingSources(meter: { readings: Reading[] }, windows: Window[]): ReadingSource[] {
    const sources = new Set<ReadingSource>();
    for (const gap of windows) {
        const point = gap.start;
        const hasHall = meter.readings.some(item => item.state === 'active' && item.source === 'hall'
            && item.start <= point && point < item.end);
        const hasDevice = meter.readings.some(item => item.state === 'active' && item.source === 'device'
            && item.start <= point && point < item.end);
        if (!hasHall) {
            sources.add('hall');
        }
        if (!hasDevice) {
            sources.add('device');
        }
    }
    return [...sources].sort();
}
