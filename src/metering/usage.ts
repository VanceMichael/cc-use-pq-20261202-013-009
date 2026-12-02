import { conflict, duration, intersects, invalid, moneyProduct, validWindow, within, type Minute, type Window } from '../core.js';

interface ReadingInput extends Window {
    receipt: string;
    unitMinutes: number;
}

export interface Reading extends ReadingInput {
    receivedAt: Minute;
}

export interface Meter {
    orderId: string;
    supplier: string;
    units: number;
    startedAt: Minute;
    readings: Reading[];
    stoppedAt?: Minute;
    sealedAt?: Minute;
}

export function start(orderId: string, supplier: string, units: number, at: Minute): Meter {
    return { orderId, supplier, units, startedAt: at, readings: [] };
}

export function stop(meter: Meter, at: Minute): void {
    if (meter.stoppedAt !== undefined || at < meter.startedAt || meter.readings.some(read => read.end > at)) {
        conflict('meter_window', '结束时间必须保留已经确认的计量');
    }
    meter.stoppedAt = at;
}

export function receive(meter: Meter, reading: ReadingInput, end: Minute, now: Minute): Reading {
    validWindow(reading, 7 * 1440);
    if (meter.sealedAt !== undefined) {
        conflict('meter_sealed', '已结算用量不能改写');
    }
    const prior = meter.readings.find(item => item.receipt === reading.receipt);
    if (prior) {
        if (prior.start !== reading.start || prior.end !== reading.end || prior.unitMinutes !== reading.unitMinutes) {
            conflict('receipt_content', '同一回执已提交不同用量');
        }
        return prior;
    }
    if (!within(reading, { start: meter.startedAt, end: meter.stoppedAt ?? end }) || reading.end > now) {
        invalid('outside_usage', '计量只可覆盖实际租用窗口内已经结束的时段');
    }
    if (reading.unitMinutes > moneyProduct(duration(reading), meter.units)) {
        invalid('usage_limit', '实报用量超过同一时段订购资源的最大使用量');
    }
    if (meter.readings.some(item => intersects(item, reading))) {
        conflict('overlap', '有重叠的计量，须重报互不重叠的时段');
    }
    const record = { ...reading, receivedAt: now };
    meter.readings.push(record);
    meter.readings.sort((a, b) => a.start - b.start || a.receipt.localeCompare(b.receipt));
    return record;
}

export function summary(meter: Meter, end: Minute) {
    const stopAt = meter.stoppedAt ?? end;
    let cursor = meter.startedAt;
    let units = 0;
    const gaps: Window[] = [];
    for (const item of meter.readings) {
        if (cursor < item.start) {
            gaps.push({ start: cursor, end: item.start });
        }
        cursor = item.end;
        units += item.unitMinutes;
    }
    if (cursor < stopAt) {
        gaps.push({ start: cursor, end: stopAt });
    }
    return {
        orderId: meter.orderId,
        supplier: meter.supplier,
        startedAt: meter.startedAt,
        stoppedAt: meter.stoppedAt,
        sealedAt: meter.sealedAt,
        provisionalTotal: units,
        gaps,
        readings: meter.readings,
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
