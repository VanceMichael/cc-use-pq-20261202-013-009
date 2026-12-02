import { conflict, invalid, lookup, type Minute } from '../core.js';
import { receive, summary, type Reading } from './usage.js';
import { orderById } from '../orders/contracts.js';
import type { State } from '../store.js';

export interface SupplyEntry {
    orderId: string;
    receipt: string;
    start: Minute;
    end: Minute;
    unitMinutes: number;
}

export function ingest(state: State, supplier: string, entries: SupplyEntry[], now: Minute) {
    const readings: { orderId: string; reading: Reading; replayed: boolean }[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
        const { orderId, ...input } = entry;
        const key = orderId + '/' + input.receipt;
        if (seen.has(key)) {
            invalid('duplicate_batch_entry', '同一批计量不能重复列出同一订单的同一回执');
        }
        seen.add(key);
        const order = orderById(state.orders, orderId);
        if (order.supplier !== supplier) {
            conflict('foreign_meter', '批量计量只能涉及该供应商自己的订单');
        }
        const meter = lookup(state.meters, orderId, '计量记录');
        const found = meter.readings.some(item => item.receipt === input.receipt);
        readings.push({ orderId, reading: receive(meter, input, order.end, now), replayed: found });
    }
    const meters = [...new Set(entries.map(item => item.orderId))].sort().map(id => {
        const meter = state.meters[id];
        const order = state.orders[id];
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
        const view = summary(meter, order.end);
        const missing = view.gaps.filter(gap => gap.start < endedThrough)
            .map(gap => ({ start: gap.start, end: Math.min(gap.end, endedThrough) }));
        if (missing.length) {
            pending.push({ orderId: order.id, missing, windowEnded: meter.stoppedAt !== undefined });
        }
    }
    return pending.sort((a, b) => a.missing[0].start - b.missing[0].start || a.orderId.localeCompare(b.orderId));
}
