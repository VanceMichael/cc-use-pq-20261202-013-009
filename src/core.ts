export type Minute = number;
export type Role = 'dispatcher' | 'tenant' | 'supplier' | 'finance';
export type Actor = { role: Role; id: string };

export class Problem extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export function invalid(code: string, message: string): never {
    throw new Problem(422, code, message);
}

export function conflict(code: string, message: string): never {
    throw new Problem(409, code, message);
}

export function absent(code: string, message: string): never {
    throw new Problem(404, code, message);
}

export function allow(actor: Actor, ...roles: Role[]): void {
    if (!roles.includes(actor.role)) {
        denied();
    }
}

export function owns(actor: Actor, role: Role, id: string): void {
    if (actor.role !== role || actor.id !== id) {
        denied();
    }
}

export function denied(): never {
    throw new Problem(403, 'forbidden', '该角色无权处理这笔业务');
}

export function lookup<T>(catalog: Record<string, T>, id: string, label: string): T {
    return Object.hasOwn(catalog, id) ? catalog[id] : absent('missing', '没有查到' + label);
}

export function unique<T>(catalog: Record<string, T>, id: string, label: string): void {
    if (Object.hasOwn(catalog, id)) {
        conflict('exists', label + '编号已经使用');
    }
}

export function moneyProduct(...numbers: number[]): number {
    const product = numbers.reduce((acc, n) => acc * n, 1);
    if (!Number.isSafeInteger(product) || product > 1_000_000_000_000) {
        invalid('amount_overflow', '预计费用超过单笔订单范围');
    }
    return product;
}

export interface Window {
    start: Minute;
    end: Minute;
}

export function intersects(a: Window, b: Window): boolean {
    return a.start < b.end && b.start < a.end;
}

export function within(inner: Window, outer: Window): boolean {
    return outer.start <= inner.start && inner.end <= outer.end;
}

export function duration(window: Window): number {
    return window.end - window.start;
}

export function validWindow(window: Window, max: number): void {
    if (duration(window) < 1 || duration(window) > max) {
        invalid('invalid_window', '服务截止须晚于开始，且时长不得超过限制');
    }
}

export function minute(date: Date): Minute {
    return Math.floor(date.getTime() / 60_000);
}
