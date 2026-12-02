import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { createDesk } from '../src/transport/server.js';
import { minute, type Actor } from '../src/core.js';

export const at = (clock: string) => '2026-12-10T' + clock + ':00Z';
export const stamp = (clock: string) => minute(new Date(at(clock)));
export const window = (start: string, end: string) => ({ start: at(start), end: at(end) });
export const queryWindow = (start: string, end: string) => '?start=' + at(start) + '&end=' + at(end);
export const finance: Actor = { role: 'finance', id: 'billing' };
export const dispatcher: Actor = { role: 'dispatcher', id: 'desk' };
export const supplier: Actor = { role: 'supplier', id: 'vendor' };
export const alternate: Actor = { role: 'supplier', id: 'west-vendor' };
export const tenant: Actor = { role: 'tenant', id: 'studio' };
export const other: Actor = { role: 'tenant', id: 'other' };

export function request(id = 'order', poolId = 'pool', start = '12:00', end = '13:00') {
    return { id, poolId, units: 1, timeout: 45, maximum: 500, ...window(start, end) };
}

export function rate(id = 'price', from = '09:00', to = '18:00') {
    return { id, ...window(from, to), unitRate: 2, bookingFee: 10, cancelFee: 3 };
}

export async function connect(t: TestContext, file?: string, start = '09:00') {
    if (!file) {
        const directory = mkdtempSync(join(tmpdir(), 'compute-desk-test-'));
        t.after(() => rmSync(directory, { force: true, recursive: true }));
        file = join(directory, 'desk.json');
    }
    let clock = stamp(start);
    let sequence = 0;
    const errors: unknown[] = [];
    const server = createDesk({ file, clock: () => clock, onError: error => errors.push(error) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const close = async () => {
        if (server.listening) {
            await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
    };
    t.after(close);

    async function request(method: string, path: string, who: Actor, data?: unknown, key?: string) {
        const response = await fetch(origin + path, {
            method,
            body: data === undefined ? undefined : JSON.stringify(data),
            headers: {
                'x-desk-role': who.role,
                'x-desk-user': who.id,
                'content-type': 'application/json',
                'idempotency-key': key ?? 'req-' + ++sequence,
            },
        });
        return { status: response.status, json: await response.json() };
    }
    return {
        file, close, errors, origin,
        time(value: string) { clock = stamp(value); },
        post(path: string, who: Actor, data: unknown, key?: string) { return request('POST', path, who, data, key); },
        async send(path: string, who: Actor, data: unknown, key?: string) {
            const reply = await request('POST', path, who, data, key);
            assert.equal(reply.status, 200, JSON.stringify(reply.json));
            return reply.json;
        },
        async get(path: string, who = dispatcher) {
            const reply = await request('GET', path, who);
            assert.equal(reply.status, 200, JSON.stringify(reply.json));
            return reply.json.result;
        },
        async fail(path: string, who: Actor, data: unknown, status: number, code: string) {
            const reply = await request('POST', path, who, data);
            assert.equal(reply.status, status, JSON.stringify(reply.json));
            assert.equal(reply.json.code, code);
        },
    };
}

export type Desk = Awaited<ReturnType<typeof connect>>;

export async function seed(desk: Desk, capacity = 2, amount = 800) {
    await desk.send('/pools', dispatcher, {
        id: 'pool', supplier: supplier.id, region: 'east', profile: 'render-small', capacity,
    });
    await desk.send('/pools/pool/tariffs', supplier, rate());
    await desk.send('/wallets', finance, { tenant: tenant.id });
    await desk.send('/wallets/studio/credit', finance, { payment: 'credit1', amount });
}

export async function book(desk: Desk, body: ReturnType<typeof request> & { voucherId?: string } = request(), who = tenant) {
    await desk.send('/quotes', who, body);
    return desk.send('/quotes/' + body.id + '/confirm', who, {});
}

export function reading(receipt: string, start: string, end: string, unitMinutes: number) {
    return { receipt, unitMinutes, ...window(start, end) };
}
