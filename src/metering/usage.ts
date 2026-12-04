import { conflict, duration, intersects, invalid, moneyProduct, validWindow, within, type Minute, type Window } from '../core.js';
import { evaluate, refreshStatus, type BillableLine, type Conclusion, type ReconciliationResult } from './reconciliation.js';
import type { Order } from '../orders/contracts.js';

export type ReadingSource = 'hall' | 'device';
export type ReadingState = 'active' | 'duplicate' | 'disputed';
export type MeteringMode = 'single' | 'dual';
export const reconciliationGraceMinutes = 24 * 60;

interface ReadingInput extends Window {
    receipt: string;
    unitMinutes: number;
    source: ReadingSource;
}

export interface Reading extends ReadingInput {
    receivedAt: Minute;
    state: ReadingState;
    conflictsWith?: string;
    duplicatedBy?: string;
}

export interface LateReading extends ReadingInput {
    receivedAt: Minute;
    classification: 'duplicate' | 'conflict' | 'gap_fill';
    segments: Array<Window & { classification: 'duplicate' | 'conflict' | 'gap_fill' }>;
}

export interface Meter {
    orderId: string;
    supplier: string;
    units: number;
    startedAt: Minute;
    readings: Reading[];
    stoppedAt?: Minute;
    sealedAt?: Minute;
    meteringMode: MeteringMode;
    conclusions: Conclusion[];
    lateReadings: LateReading[];
    settlementLines?: BillableLine[];
}

export function start(orderId: string, supplier: string, units: number, at: Minute,
    meteringMode: MeteringMode = 'single'): Meter {
    return {
        orderId, supplier, units, startedAt: at, readings: [],
        meteringMode, conclusions: [], lateReadings: [],
    };
}

export function stop(meter: Meter, at: Minute): void {
    if (meter.stoppedAt !== undefined || at < meter.startedAt || meter.readings.some(read => read.end > at)) {
        conflict('meter_window', '结束时间必须保留已经确认的计量');
    }
    meter.stoppedAt = at;
}

function sameContent(a: ReadingInput, b: Reading): boolean {
    return a.start === b.start && a.end === b.end && a.unitMinutes === b.unitMinutes && a.source === b.source;
}

export interface ReceiveOutcome {
    reading: Reading;
    replayed: boolean;
    late?: LateReading;
}

export function receive(meter: Meter, reading: ReadingInput, end: Minute, now: Minute): ReceiveOutcome {
    validWindow(reading, 7 * 1440);
    if (meter.sealedAt !== undefined && meter.meteringMode === 'single') {
        conflict('meter_sealed', '已结算用量不能改写');
    }
    const prior = meter.readings.find(item => item.receipt === reading.receipt && item.source === reading.source);
    if (prior) {
        if (!sameContent(reading, prior)) {
            conflict('receipt_content', '同一回执已提交不同用量');
        }
        return { reading: prior, replayed: true };
    }
    if (!within(reading, { start: meter.startedAt, end: meter.stoppedAt ?? end }) || reading.end > now) {
        invalid('outside_usage', '计量只可覆盖实际租用窗口内已经结束的时段');
    }
    if (reading.unitMinutes > moneyProduct(duration(reading), meter.units)) {
        invalid('usage_limit', '实报用量超过同一时段订购资源的最大使用量');
    }
    const record: Reading = { ...reading, receivedAt: now, state: 'active' };
    if (meter.sealedAt !== undefined) {
        const late = acceptLate(meter, record, now);
        return { reading: record, replayed: false, late };
    }
    if (meter.meteringMode === 'single') {
        if (reading.source !== 'hall') {
            invalid('source_not_accepted', '该订单按机房单一来源计量，不接收设备回报');
        }
        if (meter.readings.some(item => intersects(item, reading))) {
            conflict('overlap', '有重叠的计量，须重报互不重叠的时段');
        }
    } else {
        retainIntraSourceFacts(meter, record);
    }
    meter.readings.push(record);
    meter.readings.sort((a, b) => a.start - b.start || a.source.localeCompare(b.source) || a.receipt.localeCompare(b.receipt));
    return { reading: record, replayed: false };
}

function retainIntraSourceFacts(meter: Meter, incoming: Reading): void {
    for (const existing of meter.readings.filter(item => item.source === incoming.source && intersects(item, incoming))) {
        if (existing.unitMinutes === incoming.unitMinutes && existing.start === incoming.start && existing.end === incoming.end) {
            incoming.state = 'duplicate';
            incoming.duplicatedBy = existing.receipt;
        } else {
            incoming.state = 'disputed';
            incoming.conflictsWith = existing.receipt;
            if (existing.state === 'active') {
                existing.state = 'disputed';
                existing.conflictsWith = incoming.receipt;
            }
        }
    }
}

function acceptLate(meter: Meter, incoming: Reading, now: Minute): LateReading {
    const lines = meter.settlementLines ?? [];
    const segments = classifyLate(incoming, lines);
    const classification = segments.some(item => item.classification === 'conflict') ? 'conflict'
        : segments.some(item => item.classification === 'gap_fill') ? 'gap_fill' : 'duplicate';
    const late: LateReading = {
        ...incoming, receivedAt: now, classification,
        segments: segments.map(({ start, end, classification }) => ({ start, end, classification })),
    };
    meter.lateReadings.push(late);
    return late;
}

function classifyLate(reading: Reading, lines: BillableLine[]) {
    // 以已出账行的边界和迟到回执边界共同切片，逐段判定重复、冲突或填白。
    const cuts = new Set<Minute>([reading.start, reading.end]);
    for (const line of lines) {
        if (line.start > reading.start && line.start < reading.end) {
            cuts.add(line.start);
        }
        if (line.end > reading.start && line.end < reading.end) {
            cuts.add(line.end);
        }
    }
    const points = [...cuts].sort((a, b) => a - b);
    const segments: Array<Window & { classification: 'duplicate' | 'conflict' | 'gap_fill' }> = [];
    for (let index = 0; index + 1 < points.length; index += 1) {
        const start = points[index];
        const end = points[index + 1];
        const line = lines.find(item => item.start <= start && end <= item.end);
        if (!line || line.basis === 'concluded') {
            segments.push({ start, end, classification: 'gap_fill' });
            continue;
        }
        // 比较迟到回执与出账行的单位时长用量，纯整数交叉相乘，避免浮点误判。
        const readingSpan = reading.end - reading.start;
        const lineSpan = line.end - line.start;
        const agrees = reading.unitMinutes * lineSpan === line.unitMinutes * readingSpan;
        segments.push({ start, end, classification: agrees ? 'duplicate' : 'conflict' });
    }
    return segments;
}

export function summary(meter: Meter, end: Minute) {
    const stopAt = meter.stoppedAt ?? end;
    let cursor = meter.startedAt;
    let units = 0;
    const gaps: Window[] = [];
    for (const item of meter.readings) {
        if (item.state !== 'active') {
            continue;
        }
        if (meter.meteringMode === 'single' && cursor < item.start) {
            gaps.push({ start: cursor, end: item.start });
        }
        cursor = Math.max(cursor, item.end);
        units += item.unitMinutes;
    }
    if (meter.meteringMode === 'single' && cursor < stopAt) {
        gaps.push({ start: cursor, end: stopAt });
    }
    return {
        orderId: meter.orderId,
        supplier: meter.supplier,
        startedAt: meter.startedAt,
        stoppedAt: meter.stoppedAt,
        sealedAt: meter.sealedAt,
        meteringMode: meter.meteringMode,
        provisionalTotal: units,
        gaps,
        readings: meter.readings,
    };
}

export function dualSummary(meter: Meter, order: Order): ReconciliationResult & {
    conclusions: Conclusion[];
    reconcileDueAt: Minute;
    lateReadings: LateReading[];
} {
    const window = { start: meter.startedAt, end: meter.stoppedAt! };
    const result = evaluate(meter, window);
    return {
        ...result,
        conclusions: [...meter.conclusions].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)),
        reconcileDueAt: order.reconcileDueAt!,
        lateReadings: meter.lateReadings,
    };
}

export function seal(meter: Meter, now: Minute): number {
    if (meter.stoppedAt === undefined || meter.sealedAt !== undefined) {
        conflict('meter_not_closed', '需要服务结束后才能确认用量');
    }
    const result = summary(meter, meter.stoppedAt);
    if (result.gaps.length) {
        conflict('usage_incomplete', '仍有未送达的用量区间，暂不能结算');
    }
    meter.sealedAt = now;
    return result.provisionalTotal;
}

export function addConclusion(meter: Meter, input: Omit<Conclusion, 'at'>, now: Minute, dueAt: Minute): Conclusion {
    if (meter.sealedAt !== undefined) {
        conflict('meter_sealed', '已结算用量不能再补人工结论');
    }
    if (meter.stoppedAt === undefined) {
        conflict('meter_not_closed', '服务结束后才可登记人工结论');
    }
    if (now < dueAt) {
        conflict('reconciliation_open', '补核对期限未到，仍应等待供应方补报');
    }
    if (meter.conclusions.some(item => item.id === input.id)) {
        conflict('exists', '结论编号已经使用');
    }
    validWindow(input, 7 * 1440);
    if (!within(input, { start: meter.startedAt, end: meter.stoppedAt })) {
        invalid('outside_usage', '结论只能覆盖实际租用窗口内的时段');
    }
    if (meter.conclusions.some(item => intersects(item, input))) {
        conflict('conclusion_overlap', '人工结论不能相互重叠');
    }
    if (input.unitMinutes > moneyProduct(duration(input), meter.units)) {
        invalid('usage_limit', '结论用量超过同一时段订购资源的最大使用量');
    }
    const result = evaluate(meter, { start: meter.startedAt, end: meter.stoppedAt });
    const target = result.fragments.filter(fragment => intersects(fragment, input)
        && fragment.status !== 'matched'
        && !meter.conclusions.some(item => intersects(item, fragment)));
    if (!target.length) {
        invalid('conclusion_scope', '结论只能覆盖尚未核对且未下结论的片段');
    }
    const ordered = [...target].sort((a, b) => a.start - b.start);
    const exactCover = ordered[0].start === input.start && ordered.at(-1)!.end === input.end
        && ordered.every((fragment, index) => index === 0 || fragment.start === ordered[index - 1].end);
    if (!exactCover) {
        invalid('conclusion_scope', '结论须恰好覆盖连续的未核对片段，不能跨越已核对区间');
    }
    const conclusion: Conclusion = { ...input, at: now };
    meter.conclusions.push(conclusion);
    return conclusion;
}

export function sealDual(meter: Meter, now: Minute): ReconciliationResult {
    if (meter.stoppedAt === undefined || meter.sealedAt !== undefined) {
        conflict('meter_not_closed', '需要服务结束后才能确认用量');
    }
    const result = evaluate(meter, { start: meter.startedAt, end: meter.stoppedAt });
    if (result.unresolved.length) {
        conflict('usage_unreconciled', '仍有无法核对的用量片段，暂不能结算');
    }
    meter.sealedAt = now;
    meter.settlementLines = result.billable.map(line => ({ ...line }));
    return result;
}

export function syncOrderStatus(order: Order, meter: Meter | undefined): void {
    const next = refreshStatus(order, meter);
    order.status = next;
}
