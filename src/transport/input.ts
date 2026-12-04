import { invalid, minute, Problem, type Actor, type Role } from '../core.js';
import { profiles } from '../inventory/pools.js';
import type { ReadingSource } from '../metering/usage.js';
import type { IncomingHttpHeaders } from 'node:http';

export type ObjectInput = Record<string, unknown>;
const reserved = new Set(Object.getOwnPropertyNames(Object.prototype));
const roles: Role[] = ['dispatcher', 'tenant', 'supplier', 'finance'];

export function identifier(value: unknown, field: string) {
    if (typeof value !== 'string' || !/^[\w-]{1,64}$/.test(value) || reserved.has(value)) {
        invalid('identifier', field + '须是最多 64 位的字母、数字、下划线或连字符');
    }
    return value;
}

export function explanation(value: unknown, field: string) {
    if (typeof value !== 'string' || !value.trim() || value.length > 500) {
        invalid('text', field + '须填写且最多 500 字符');
    }
    return value.trim();
}

export function count(value: unknown, field: string, min: number, max: number) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        invalid('integer', `${field}须为 ${min} 至 ${max} 的整数`);
    }
    return value;
}

export function flag(value: unknown, field: string): boolean {
    if (typeof value !== 'boolean') {
        invalid('boolean', field + '须为布尔值');
    }
    return value;
}

export function source(value: unknown): ReadingSource {
    return pick(value, '回报来源', ['hall', 'device']);
}

export function optionalFlag(value: unknown, field: string): boolean | undefined {
    return value === undefined ? undefined : flag(value, field);
}

export function pick<T extends string>(value: unknown, label: string, options: readonly T[]): T {
    if (typeof value !== 'string' || !options.includes(value as T)) {
        invalid('choice', label + '不在支持范围');
    }
    return value as T;
}

export function time(value: unknown, label: string): number {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/.test(value)) {
        invalid('timestamp', label + '须使用 UTC 整分钟时间');
    }
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()) || date.toISOString().replace('.000Z', 'Z') !== value) {
        invalid('timestamp', label + '不是有效的日期');
    }
    return minute(date);
}

export function window(object: ObjectInput) {
    return { start: time(object.start, '开始'), end: time(object.end, '结束') };
}

export function body(value: unknown): ObjectInput {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        invalid('body', '请求需要 JSON 对象');
    }
    return value as ObjectInput;
}

export function actor(headers: IncomingHttpHeaders): Actor {
    if (!headers['x-desk-role'] || !headers['x-desk-user']) {
        throw new Problem(401, 'actor_required', '须提供可信的角色和用户编号');
    }
    return { role: pick(headers['x-desk-role'], '角色', roles), id: identifier(headers['x-desk-user'], '用户') };
}

export function field(params: URLSearchParams, key: string) {
    return params.get(key) ?? undefined;
}

export function optionalId(value: unknown, name: string) {
    return value === undefined ? undefined : identifier(value, name);
}

export function page(params: URLSearchParams, key: string, fallback: number, min: number, max: number) {
    const value = field(params, key);
    if (value === undefined) {
        return fallback;
    }
    if (!/^\d+$/.test(value)) {
        invalid('integer', key + '须为十进制整数');
    }
    return count(Number(value), key, min, max);
}

export function pool(data: ObjectInput) {
    return {
        id: identifier(data.id, '资源池'),
        supplier: identifier(data.supplier, '供应方'),
        region: identifier(data.region, '地区'),
        profile: pick(data.profile, '产品规格', profiles),
        capacity: count(data.capacity, '库存', 1, 256),
    };
}

export function quote(data: ObjectInput, tenant: string) {
    return {
        ...window(data),
        id: identifier(data.id, '报价'),
        tenant,
        poolId: identifier(data.poolId, '资源池'),
        units: count(data.units, '资源数', 1, 256),
        timeout: count(data.timeout, '短时占位分钟数', 1, 90),
        maximum: count(data.maximum, '费用上限', 1, 1_000_000_000_000),
        voucherId: optionalId(data.voucherId, '算力券'),
        dualMetering: optionalFlag(data.dualMetering, '双来源核对'),
    };
}

export function tariff(data: ObjectInput, poolId: string) {
    return {
        ...window(data),
        id: identifier(data.id, '价目编号'),
        poolId,
        unitRate: count(data.unitRate, '单位分钟费', 1, 100_000),
        bookingFee: count(data.bookingFee, '办理费', 0, 1_000_000),
        cancelFee: count(data.cancelFee, '取消费', 0, 1_000_000),
    };
}

export function list<T>(value: unknown, label: string, maximum: number, read: (item: ObjectInput) => T): T[] {
    if (!Array.isArray(value) || !value.length || value.length > maximum) {
        invalid('list', `${label}需要 1 至 ${maximum} 项`);
    }
    return value.map(item => read(body(item)));
}
