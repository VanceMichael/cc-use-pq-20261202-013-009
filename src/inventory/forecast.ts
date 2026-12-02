import { intersects, invalid, validWindow, type Minute, type Window } from '../core.js';
import type { Allocation, Inventory, Pool } from './pools.js';

interface Segment extends Window {
    booked: number;
    held: number;
    sellable: number;
    cause: 'open' | 'draining' | 'maintenance' | 'past';
}

function sections(window: Window, pool: Pool, items: Allocation[], now: Minute) {
    const points = new Set([window.start, window.end]);
    const append = (point: Minute) => {
        if (point > window.start && point < window.end) {
            points.add(point);
        }
    };
    append(now);
    for (const item of [...pool.maintenance, ...items]) {
        append(item.start);
        append(item.end);
    }
    return [...points].sort((a, b) => a - b);
}

function same(a: Segment, b: Segment) {
    return a.booked === b.booked && a.held === b.held && a.sellable === b.sellable && a.cause === b.cause;
}

export function forecast(inventory: Inventory, pool: Pool, window: Window, now: Minute) {
    validWindow(window, 7 * 1440);
    if (window.end <= now) {
        invalid('forecast_past', '容量展望需要包括尚未过去的日期');
    }
    const allocations = Object.values(inventory.allocations)
        .filter(a => a.poolId === pool.id && intersects(a, window)
            && (a.state === 'booked' || a.state === 'hold' && a.expiresAt > now));
    const points = sections(window, pool, allocations, now);
    const segments: Segment[] = [];
    for (const [index, start] of points.slice(0, -1).entries()) {
        const end = points[index + 1];
        const active = allocations.filter(item => intersects(item, { start, end }));
        const booked = active.filter(a => a.state === 'booked').reduce((count, a) => count + a.units, 0);
        const held = active.filter(a => a.state === 'hold').reduce((count, a) => count + a.units, 0);
        const cause = end <= now ? 'past' : pool.state === 'draining' ? 'draining'
            : pool.maintenance.some(item => intersects(item, { start, end })) ? 'maintenance' : 'open';
        const next: Segment = {
            start,
            end,
            booked,
            held,
            sellable: cause === 'open' ? Math.max(0, pool.capacity - booked - held) : 0,
            cause,
        };
        const previous = segments.at(-1);
        if (previous && same(previous, next)) {
            previous.end = end;
        } else {
            segments.push(next);
        }
    }
    return { pool: pool.id, capacity: pool.capacity, asOf: now, segments };
}
