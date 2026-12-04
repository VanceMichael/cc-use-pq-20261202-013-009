import { intersects, type Minute, type Window } from '../core.js';
import type { Meter, Reading, ReadingSource } from './usage.js';
import type { Order } from '../orders/contracts.js';

export type FragmentStatus = 'matched' | 'single_side' | 'gap' | 'source_conflict';

export interface ReconciliationFragment extends Window {
    status: FragmentStatus;
    sources: ReadingSource[];
    hall?: { receipt: string; unitMinutes: number };
    device?: { receipt: string; unitMinutes: number };
}

interface MatchedBlock extends Window {
    unitMinutes: number;
    hallReceipts: string[];
    deviceReceipts: string[];
}

export interface BillableLine extends Window {
    basis: 'reported' | 'concluded';
    unitMinutes: number;
    hallReceipts: string[];
    deviceReceipts: string[];
    conclusionId?: string;
    reason?: string;
}

export interface ReconciliationResult {
    window: Window;
    fragments: ReconciliationFragment[];
    billable: BillableLine[];
    unresolved: Window[];
    matchedUsage: number;
    concludedUsage: number;
}

export interface Conclusion extends Window {
    id: string;
    unitMinutes: number;
    reason: string;
    at: Minute;
}

export function activeReadings(meter: Meter, source?: ReadingSource): Reading[] {
    return meter.readings.filter(item => item.state === 'active'
        && (source === undefined || item.source === source));
}

function sourceCover(readings: Reading[], point: Minute): Reading | undefined {
    return readings.find(item => item.start <= point && point < item.end);
}

function pushUnion(bounds: Set<Minute>, readings: Reading[], window: Window): void {
    bounds.add(window.start);
    bounds.add(window.end);
    for (const item of readings) {
        if (item.start > window.start) {
            bounds.add(item.start);
        }
        if (item.end < window.end) {
            bounds.add(item.end);
        }
    }
}

function withinWindow(window: Window, point: Minute): boolean {
    return point >= window.start && point <= window.end;
}

/**
 * 以两来源全部边界的并集切分服务窗口。单方粗粒度回执不会替另一方声明
 * 每个细片都一致：只有边界对齐、用量可以加总核对的整块才认定一致。
 */
export function evaluate(meter: Meter, window: Window): ReconciliationResult {
    const hall = activeReadings(meter, 'hall');
    const device = activeReadings(meter, 'device');
    const disputed = meter.readings.filter(item => item.state === 'disputed');
    const bounds = new Set<Minute>();
    pushUnion(bounds, hall, window);
    pushUnion(bounds, device, window);
    for (const item of disputed) {
        if (withinWindow(window, item.start)) {
            bounds.add(item.start);
        }
        if (withinWindow(window, item.end)) {
            bounds.add(item.end);
        }
    }
    const points = [...bounds].sort((a, b) => a - b);
    const fragments: ReconciliationFragment[] = [];
    for (let index = 0; index + 1 < points.length; index += 1) {
        const start = points[index];
        const end = points[index + 1];
        if (start < window.start || end > window.end || start >= end) {
            continue;
        }
        const hallReading = sourceCover(hall, start);
        const deviceReading = sourceCover(device, start);
        const sources: ReadingSource[] = [];
        if (hallReading) {
            sources.push('hall');
        }
        if (deviceReading) {
            sources.push('device');
        }
        let status: FragmentStatus;
        if (hallReading && deviceReading) {
            status = hallReading.unitMinutes === deviceReading.unitMinutes ? 'matched' : 'single_side';
        } else if (hallReading || deviceReading) {
            status = 'single_side';
        } else {
            status = 'gap';
        }
        if (disputed.some(item => intersects(item, { start, end }))) {
            status = 'source_conflict';
        }
        fragments.push({
            start, end, status, sources,
            hall: hallReading ? { receipt: hallReading.receipt, unitMinutes: hallReading.unitMinutes } : undefined,
            device: deviceReading ? { receipt: deviceReading.receipt, unitMinutes: deviceReading.unitMinutes } : undefined,
        });
    }

    // 粗粒度对细粒度的整块核对：一个来源的单张回执恰好覆盖整段，
    // 另一来源的回执恰好铺满且不跨界时，比较两边用量之和。
    const blocks: MatchedBlock[] = [];
    let cursor = 0;
    while (cursor < fragments.length) {
        const first = fragments[cursor];
        if (first.status !== 'single_side' || first.sources.length !== 2) {
            cursor += 1;
            continue;
        }
        let end = cursor + 1;
        while (end < fragments.length
            && fragments[end].status === 'single_side'
            && fragments[end].sources.length === 2) {
            end += 1;
        }
        const block = { start: first.start, end: fragments[end - 1].end };
        const rollup = tryRollup(hall, device, block);
        if (rollup === 'matched' || rollup === 'conflict') {
            for (let k = cursor; k < end; k += 1) {
                fragments[k].status = rollup === 'matched' ? 'matched' : 'source_conflict';
            }
            if (rollup === 'matched') {
                blocks.push({
                    ...block,
                    unitMinutes: rollupTotal(hall, device, block),
                    hallReceipts: hall.filter(item => intersects(item, block)).map(item => item.receipt).sort(),
                    deviceReceipts: device.filter(item => intersects(item, block)).map(item => item.receipt).sort(),
                });
            }
        }
        cursor = end;
    }

    return build(meter, window, fragments, blocks);
}

function rollupTotal(hall: Reading[], device: Reading[], block: Window): number {
    const hallIn = hall.filter(item => intersects(item, block));
    const deviceIn = device.filter(item => intersects(item, block));
    // 整块核对通过时两边总量相等，取铺满一方的加总值，避免把粗回执重复计入。
    if (hallIn.length === 1 && hallIn[0].start === block.start && hallIn[0].end === block.end) {
        return deviceIn.reduce((sum, item) => sum + item.unitMinutes, 0);
    }
    return hallIn.reduce((sum, item) => sum + item.unitMinutes, 0);
}

function tryRollup(hall: Reading[], device: Reading[], block: Window): 'matched' | 'conflict' | undefined {
    const hallIn = hall.filter(item => intersects(item, block));
    const deviceIn = device.filter(item => intersects(item, block));
    const hallCovers = hallIn.length === 1 && hallIn[0].start === block.start && hallIn[0].end === block.end;
    const deviceCovers = deviceIn.length === 1 && deviceIn[0].start === block.start && deviceIn[0].end === block.end;
    const hallTiles = hallIn.length > 0 && hallIn.every(item => item.start >= block.start && item.end <= block.end)
        && coversBlock(hallIn, block);
    const deviceTiles = deviceIn.length > 0 && deviceIn.every(item => item.start >= block.start && item.end <= block.end)
        && coversBlock(deviceIn, block);
    if (hallCovers && deviceTiles) {
        const hallTotal = hallIn[0].unitMinutes;
        const deviceTotal = deviceIn.reduce((sum, item) => sum + item.unitMinutes, 0);
        return hallTotal === deviceTotal ? 'matched' : 'conflict';
    }
    if (deviceCovers && hallTiles) {
        const deviceTotal = deviceIn[0].unitMinutes;
        const hallTotal = hallIn.reduce((sum, item) => sum + item.unitMinutes, 0);
        return hallTotal === deviceTotal ? 'matched' : 'conflict';
    }
    return undefined;
}

function coversBlock(readings: Reading[], block: Window): boolean {
    const ordered = [...readings].sort((a, b) => a.start - b.start);
    let cursor = block.start;
    for (const item of ordered) {
        if (item.start !== cursor) {
            return false;
        }
        cursor = item.end;
    }
    return cursor === block.end;
}

function build(meter: Meter, window: Window, fragments: ReconciliationFragment[], blocks: MatchedBlock[]): ReconciliationResult {
    const billable: BillableLine[] = [];
    const unresolved: Window[] = [];
    let matchedUsage = 0;
    let concludedUsage = 0;
    const conclusions = [...meter.conclusions].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    const coveredByBlock = (fragment: ReconciliationFragment) =>
        blocks.some(block => block.start <= fragment.start && fragment.end <= block.end);
    for (const fragment of fragments) {
        const conclusion = conclusions.find(item => intersects(item, fragment));
        if (conclusion) {
            billable.push({
                start: fragment.start, end: fragment.end, basis: 'concluded',
                unitMinutes: 0, hallReceipts: [], deviceReceipts: [],
                conclusionId: conclusion.id, reason: conclusion.reason,
            });
            continue;
        }
        if (fragment.status !== 'matched') {
            unresolved.push({ start: fragment.start, end: fragment.end });
            continue;
        }
        if (coveredByBlock(fragment)) {
            continue;
        }
        billable.push({
            start: fragment.start, end: fragment.end, basis: 'reported',
            unitMinutes: fragment.hall!.unitMinutes,
            hallReceipts: [fragment.hall!.receipt],
            deviceReceipts: [fragment.device!.receipt],
        });
        matchedUsage += fragment.hall!.unitMinutes;
    }
    for (const block of blocks) {
        billable.push({
            start: block.start, end: block.end, basis: 'reported',
            unitMinutes: block.unitMinutes,
            hallReceipts: block.hallReceipts,
            deviceReceipts: block.deviceReceipts,
        });
        matchedUsage += block.unitMinutes;
    }
    // 结论行按结论编号合并回结论原窗口，保留人工结论的用量。
    const concludedLines: BillableLine[] = [];
    for (const conclusion of conclusions) {
        const pieces = billable.filter(line => line.basis === 'concluded' && line.conclusionId === conclusion.id);
        if (!pieces.length) {
            continue;
        }
        concludedLines.push({
            start: conclusion.start, end: conclusion.end, basis: 'concluded',
            unitMinutes: conclusion.unitMinutes, hallReceipts: [], deviceReceipts: [],
            conclusionId: conclusion.id, reason: conclusion.reason,
        });
        concludedUsage += conclusion.unitMinutes;
    }
    const reportedLines = mergeReported(billable.filter(line => line.basis === 'reported'));
    return {
        window,
        fragments,
        billable: [...reportedLines, ...concludedLines].sort((a, b) => a.start - b.start),
        unresolved: mergeWindows(unresolved),
        matchedUsage,
        concludedUsage,
    };
}

function mergeReported(lines: BillableLine[]): BillableLine[] {
    const merged: BillableLine[] = [];
    for (const line of lines) {
        const previous = merged.at(-1);
        if (previous && previous.basis === 'reported' && previous.end === line.start
            && sameReceipts(previous, line)) {
            previous.end = line.end;
            previous.unitMinutes += line.unitMinutes;
            previous.hallReceipts = unionReceipts(previous.hallReceipts, line.hallReceipts);
            previous.deviceReceipts = unionReceipts(previous.deviceReceipts, line.deviceReceipts);
        } else {
            merged.push({ ...line, hallReceipts: [...line.hallReceipts], deviceReceipts: [...line.deviceReceipts] });
        }
    }
    return merged;
}

function sameReceipts(a: BillableLine, b: BillableLine): boolean {
    return a.hallReceipts.join('|') === b.hallReceipts.join('|')
        && a.deviceReceipts.join('|') === b.deviceReceipts.join('|');
}

function unionReceipts(a: string[], b: string[]): string[] {
    return [...new Set([...a, ...b])].sort();
}

function mergeWindows(windows: Window[]): Window[] {
    const merged: Window[] = [];
    for (const item of windows.sort((a, b) => a.start - b.start)) {
        const previous = merged.at(-1);
        if (previous && previous.end >= item.start) {
            previous.end = Math.max(previous.end, item.end);
        } else {
            merged.push({ ...item });
        }
    }
    return merged;
}

/** 双来源订单在有新事实后重新判断是否仍处于待补核对。 */
export function refreshStatus(order: Order, meter: Meter | undefined): Order['status'] {
    if (order.meteringMode !== 'dual') {
        return order.status;
    }
    if (!meter || meter.stoppedAt === undefined) {
        return order.status;
    }
    const result = evaluate(meter, { start: meter.startedAt, end: meter.stoppedAt });
    if (order.status === 'reconciliation_pending') {
        return result.unresolved.length ? 'reconciliation_pending' : 'awaiting_usage';
    }
    if (order.status === 'awaiting_usage') {
        return result.unresolved.length ? 'reconciliation_pending' : 'awaiting_usage';
    }
    return order.status;
}
