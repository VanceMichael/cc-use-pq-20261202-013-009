import { conflict, intersects, invalid, lookup, unique, validWindow, type Minute, type Window } from '../core.js';

export const profiles = ['render-small', 'render-wide', 'simulation'] as const;
export type Profile = typeof profiles[number];

export interface Pool {
    id: string;
    supplier: string;
    region: string;
    profile: Profile;
    capacity: number;
    state: 'open' | 'draining';
    maintenance: Maintenance[];
}

interface Maintenance extends Window {
    id: string;
    reason: string;
}

export interface Allocation extends Window {
    id: string;
    poolId: string;
    units: number;
    state: 'hold' | 'booked' | 'closed';
    expiresAt: Minute;
    closedAt?: Minute;
    reason?: string;
}

export interface Inventory {
    pools: Record<string, Pool>;
    allocations: Record<string, Allocation>;
}

export function register(inventory: Inventory, pool: Omit<Pool, 'state' | 'maintenance'>): Pool {
    unique(inventory.pools, pool.id, '资源池');
    const record: Pool = { ...pool, state: 'open', maintenance: [] };
    inventory.pools[record.id] = record;
    return record;
}

export function getPool(inventory: Inventory, id: string): Pool {
    return lookup(inventory.pools, id, '资源池');
}

export function getAllocation(inventory: Inventory, id: string): Allocation {
    return lookup(inventory.allocations, id, '租用承诺');
}

function openAllocations(inventory: Inventory, poolId: string, now: Minute): Allocation[] {
    return Object.values(inventory.allocations).filter(item => item.poolId === poolId
        && item.end > now && (item.state === 'booked' || (item.state === 'hold' && item.expiresAt > now)));
}

function occupancy(allocations: Allocation[], window: Window): number {
    const changes = new Map<Minute, number>();
    for (const item of allocations.filter(item => intersects(window, item))) {
        const start = Math.max(window.start, item.start);
        const end = Math.min(window.end, item.end);
        changes.set(start, (changes.get(start) ?? 0) + item.units);
        changes.set(end, (changes.get(end) ?? 0) - item.units);
    }
    let peak = 0;
    let count = 0;
    for (const t of [...changes.keys()].sort((a, b) => a - b)) {
        count += changes.get(t) ?? 0;
        peak = Math.max(count, peak);
    }
    return peak;
}

export function availability(inventory: Inventory, pool: Pool, window: Window, now: Minute): number {
    if (pool.state !== 'open' || window.start < now || pool.maintenance.some(item => intersects(window, item))) {
        return 0;
    }
    return Math.max(0, pool.capacity - occupancy(openAllocations(inventory, pool.id, now), window));
}

export function offer(inventory: Inventory, input: Omit<Allocation, 'state'>, now: Minute): Allocation {
    unique(inventory.allocations, input.id, '租用承诺');
    const pool = getPool(inventory, input.poolId);
    validWindow(input, 7 * 1440);
    if (input.end <= now || input.start < now || input.expiresAt <= now || input.expiresAt > input.start) {
        invalid('hold_window', '短时占位须在服务开始前过期，且须留出确认时间');
    }
    if (input.units > availability(inventory, pool, input, now)) {
        conflict('capacity', '资源池在所选窗口的连续可用容量不足');
    }
    const allocation: Allocation = { ...input, state: 'hold' };
    inventory.allocations[input.id] = allocation;
    return allocation;
}

export function book(inventory: Inventory, id: string, now: Minute): Allocation {
    const item = getAllocation(inventory, id);
    const pool = getPool(inventory, item.poolId);
    if (item.state !== 'hold' || item.expiresAt <= now || pool.state !== 'open'
        || pool.maintenance.some(block => intersects(item, block))) {
        conflict('hold_inactive', '占位已经失效，须重新报价');
    }
    item.state = 'booked';
    return item;
}

export function release(inventory: Inventory, id: string, now: Minute, reason: string): void {
    const item = getAllocation(inventory, id);
    if (item.state !== 'closed') {
        item.state = 'closed';
        item.closedAt = now;
        item.reason = reason;
    }
}

export function changeCapacity(inventory: Inventory, id: string, next: number, now: Minute): Pool {
    const pool = getPool(inventory, id);
    const active = openAllocations(inventory, id, now);
    if (active.length) {
        const last = Math.max(...active.map(item => item.end));
        if (occupancy(active, { start: now, end: last }) > next) {
            conflict('capacity_promised', '新容量低于现有预约和仍有效的报价占位');
        }
    }
    pool.capacity = next;
    return pool;
}

export function changeState(inventory: Inventory, id: string, state: Pool['state']): Pool {
    const pool = getPool(inventory, id);
    if (pool.state === state) {
        conflict('pool_state', '资源池已是所指定的状态');
    }
    pool.state = state;
    return pool;
}

export function blockWindow(inventory: Inventory, id: string, item: Maintenance, now: Minute): string[] {
    const pool = getPool(inventory, id);
    validWindow(item, 30 * 1440);
    if (item.start < now || pool.maintenance.some(block => block.id === item.id || intersects(block, item))) {
        invalid('maintenance_window', '维护窗口须在未来且与已登记的维护互不重叠');
    }
    const conflicts = openAllocations(inventory, id, now).filter(allocation => intersects(allocation, item));
    if (conflicts.some(allocation => allocation.state === 'booked')) {
        conflict('maintenance_promised', '该维护窗口与已确认租用冲突');
    }
    pool.maintenance.push(item);
    pool.maintenance.sort((a, b) => a.start - b.start);
    return conflicts.map(allocation => allocation.id).sort();
}

export function market(inventory: Inventory, request: Window & { profile: Profile; region?: string; units: number }, now: Minute) {
    validWindow(request, 7 * 1440);
    return Object.values(inventory.pools)
        .filter(pool => pool.profile === request.profile && (!request.region || request.region === pool.region))
        .map(pool => ({ id: pool.id, region: pool.region, available: availability(inventory, pool, request, now) }))
        .filter(pool => pool.available >= request.units)
        .sort((a, b) => b.available - a.available || a.id.localeCompare(b.id));
}

export function clearMaintenance(inventory: Inventory, poolId: string, maintenanceId: string, now: Minute): Pool {
    const pool = getPool(inventory, poolId);
    const window = pool.maintenance.find(item => item.id === maintenanceId);
    if (!window || window.start <= now) {
        conflict('maintenance_commenced', '没有尚未开始的指定维护窗口');
    }
    pool.maintenance = pool.maintenance.filter(item => item !== window);
    return pool;
}
