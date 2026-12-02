import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { conflict, type Actor, type Minute } from './core.js';
import type { Inventory } from './inventory/pools.js';
import type { Tariff } from './billing/tariffs.js';
import type { Ledger } from './billing/ledger.js';
import type { Incident } from './inventory/incidents.js';
import type { Meter } from './metering/usage.js';
import type { Offer, Order } from './orders/contracts.js';

export interface State {
    inventory: Inventory;
    incidents: Record<string, Incident>;
    tariffs: Record<string, Tariff>;
    ledger: Ledger;
    meters: Record<string, Meter>;
    quotes: Record<string, Offer>;
    orders: Record<string, Order>;
}

interface Audit {
    revision: number;
    at: Minute;
    actor: Actor;
    action: string;
    subject: string;
}

interface Written extends Audit {
    requestKey: string;
    fingerprint: string;
    response: unknown;
}

interface Stored {
    schema: 1;
    state: State;
    writes: Written[];
}

export interface Mutation {
    actor: Actor;
    at: Minute;
    action: string;
    subject: string;
    key: string;
    fingerprint: string;
}

export function digest(input: string): string {
    return createHash('sha256').update(input).digest('hex');
}

export function canonical(value: unknown): string {
    return JSON.stringify(value, (_key, item: unknown) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            return item;
        }
        return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    });
}

function empty(): Stored {
    return {
        schema: 1,
        state: {
            inventory: { pools: {}, allocations: {} },
            tariffs: {},
            incidents: {},
            ledger: { wallets: {}, vouchers: {}, commitments: {}, entries: [], receipts: {} },
            meters: {},
            quotes: {},
            orders: {},
        },
        writes: [],
    };
}

function readSnapshot(file: string): Stored {
    if (!existsSync(file)) {
        return empty();
    }
    const text = readFileSync(file, 'utf8');
    const offset = text.indexOf('\n');
    const checksum = text.slice(0, offset);
    const body = text.slice(offset + 1);
    if (offset !== 64 || checksum !== digest(body)) {
        throw new Error('办理快照不完整，拒绝以空账启动');
    }
    const document: Stored = JSON.parse(body);
    if (document.schema !== 1 || !document.state || !Array.isArray(document.writes)
        || document.writes.some((item, index) => item.revision !== index + 1)) {
        throw new Error('不能读取这个版本的办理快照');
    }
    return document;
}

export class Store {
    private current: Stored;
    private index: Map<string, Written>;

    constructor(readonly file: string) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        this.current = readSnapshot(file);
        this.index = new Map(this.current.writes.map(entry => [entry.requestKey, entry]));
    }

    inspect<T>(select: (state: Readonly<State>, revision: number) => T): T {
        return select(structuredClone(this.current.state), this.current.writes.length);
    }

    update<T>(command: Mutation, mutate: (state: State) => T) {
        const requestKey = [command.actor.role, command.actor.id, command.key].join('/');
        const prior = this.index.get(requestKey);
        if (prior) {
            if (prior.fingerprint !== command.fingerprint) {
                conflict('replay_mismatch', '此请求编号已提交不同的办理内容');
            }
            return { result: prior.response, revision: prior.revision, replayed: true };
        }
        const last = this.current.writes.at(-1);
        if (last && last.at > command.at) {
            conflict('clock_changed', '当前时间早于上次办理，稍后按原请求编号重试');
        }
        const state = structuredClone(this.current.state);
        const result = mutate(state);
        const entry: Written = {
            revision: this.current.writes.length + 1,
            at: command.at,
            actor: command.actor,
            action: command.action,
            subject: command.subject,
            requestKey,
            fingerprint: command.fingerprint,
            response: structuredClone(result),
        };
        const next: Stored = { schema: 1, state, writes: [...this.current.writes, entry] };
        this.save(next);
        this.current = next;
        this.index.set(requestKey, entry);
        return { result, revision: entry.revision, replayed: false };
    }

    audit(after: number, limit: number, subject?: string) {
        const found = this.current.writes
            .filter(item => item.revision > after && (!subject || item.subject === subject))
            .slice(0, limit + 1);
        const entries: Audit[] = found.slice(0, limit).map(({ revision, at, actor, action, subject }) => ({ revision, at, actor, action, subject }));
        return { entries, next: found.length > limit ? entries.at(-1)?.revision : null, head: this.current.writes.length };
    }

    private save(document: Stored): void {
        const directory = dirname(this.file);
        const temporary = join(directory, basename(this.file) + '.' + randomUUID() + '.pending');
        const body = JSON.stringify(document);
        const handle = openSync(temporary, 'wx', 0o600);
        try {
            try {
                writeFileSync(handle, digest(body) + '\n' + body, 'utf8');
                fsyncSync(handle);
            } finally {
                closeSync(handle);
            }
            renameSync(temporary, this.file);
            const parent = openSync(directory, 'r');
            try {
                fsyncSync(parent);
            } finally {
                closeSync(parent);
            }
        } catch (error) {
            // A rename may already have committed even if directory sync failed.
            this.current = readSnapshot(this.file);
            this.index = new Map(this.current.writes.map(entry => [entry.requestKey, entry]));
            throw error;
        } finally {
            if (existsSync(temporary)) {
                unlinkSync(temporary);
            }
        }
    }
}
