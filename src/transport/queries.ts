import { allow, owns, type Actor, type Minute } from '../core.js';
import type { State, Store } from '../store.js';
import { getPool, market, profiles } from '../inventory/pools.js';
import { offers as tariffOffers, priceFor } from '../billing/tariffs.js';
import { reception } from '../metering/deliveries.js';
import { activeIncident } from '../inventory/incidents.js';
import { forecast } from '../inventory/forecast.js';
import { reconciliation } from '../billing/reports.js';
import { statement } from '../billing/ledger.js';
import { alternatives } from '../orders/options.js';
import { orderEvents } from '../orders/linkage.js';
import { quoteById } from '../orders/contracts.js';
import * as readback from '../orders/readback.js';
import * as input from './input.js';

interface Query {
    state: State;
    store: Store;
    actor: Actor;
    ids: string[];
    now: Minute;
    params: URLSearchParams;
}

export interface QueryRoute {
    path: RegExp;
    execute: (input: Query) => unknown;
}

export const queries: QueryRoute[] = [
    {
        path: /^\/market$/,
        execute: ({ state, params, now }) => {
            const window = input.window({ start: input.field(params, 'start'), end: input.field(params, 'end') });
            const profile = input.pick(input.field(params, 'profile'), '产品规格', profiles);
            const units = input.page(params, 'units', 1, 1, 256);
            const region = input.optionalId(input.field(params, 'region'), '地区');
            return market(state.inventory, { ...window, profile, units, region }, now)
                .flatMap(pool => {
                    if (activeIncident(state, pool.id)) {
                        return [];
                    }
                    const tariff = tariffOffers(state.tariffs, pool.id, now)
                        .some(price => price.start <= window.start && price.end >= window.end);
                    return tariff ? [{ ...pool, price: priceFor(state.tariffs, pool.id, window, units) }] : [];
                })
                .sort((a, b) => a.price.ceiling - b.price.ceiling || a.id.localeCompare(b.id));
        },
    },
    {
        path: /^\/market\/alternatives$/,
        execute: ({ state, actor, params, now }) => {
            allow(actor, 'tenant');
            const window = input.window({ start: input.field(params, 'start'), end: input.field(params, 'end') });
            return alternatives(state, {
                ...window,
                profile: input.pick(input.field(params, 'profile'), '产品规格', profiles),
                tenant: actor.id,
                units: input.page(params, 'units', 1, 1, 256),
                minutes: input.page(params, 'minutes', 30, 1, 7 * 1440),
                region: input.optionalId(input.field(params, 'region'), '地区'),
                voucherId: input.optionalId(input.field(params, 'voucher'), '算力券'),
                maximum: input.page(params, 'maximum', 1_000_000_000_000, 1, 1_000_000_000_000),
            }, now);
        },
    },
    {
        path: /^\/pools\/([^/]+)$/,
        execute: ({ state, actor, ids, now }) => {
            const pool = getPool(state.inventory, ids[0]);
            if (actor.role !== 'dispatcher') {
                owns(actor, 'supplier', pool.supplier);
            }
            return { ...pool, tariffs: tariffOffers(state.tariffs, pool.id, now) };
        },
    },
    {
        path: /^\/wallets\/([^/]+)$/,
        execute: ({ state, actor, ids, now, params }) => {
            if (actor.role !== 'finance' && actor.role !== 'dispatcher') {
                owns(actor, 'tenant', ids[0]);
            }
            return statement(state.ledger, ids[0], now, input.page(params, 'after', 0, 0, Number.MAX_SAFE_INTEGER),
                input.page(params, 'limit', 30, 1, 100));
        },
    },
    {
        path: /^\/quotes\/([^/]+)$/,
        execute: ({ state, actor, ids, now }) => readback.quoteView(state, ids[0], actor, now),
    },
    {
        path: /^\/orders$/,
        execute: ({ state, actor, params }) => {
            const raw = input.field(params, 'status');
            const status = raw === undefined ? undefined
                : input.pick(raw, '订单状态', ['reserved', 'running', 'awaiting_usage', 'reconciliation_pending', 'settled']);
            const after = input.optionalId(input.field(params, 'after'), '游标');
            return readback.allOrders(state, actor, status, after, input.page(params, 'limit', 30, 1, 100));
        },
    },
    {
        path: /^\/orders\/([^/]+)$/,
        execute: ({ state, actor, ids }) => readback.orderView(state, ids[0], actor),
    },
    {
        path: /^\/quotes\/([^/]+)\/history$/,
        execute: ({ state, actor, ids }) => {
            const quote = quoteById(state.quotes, ids[0]);
            return orderEvents(state, actor, quote.id);
        },
    },
    {
        path: /^\/invoices\/([^/]+)$/,
        execute: ({ state, actor, ids }) => readback.invoiceView(state, ids[0], actor),
    },
    {
        path: /^\/pools\/([^/]+)\/forecast$/,
        execute: ({ state, actor, ids, now, params }) => {
            const pool = getPool(state.inventory, ids[0]);
            if (actor.role !== 'dispatcher') {
                owns(actor, 'supplier', pool.supplier);
            }
            const window = input.window({ start: input.field(params, 'start'), end: input.field(params, 'end') });
            const incident = activeIncident(state, pool.id);
            const output = forecast(state.inventory, pool, window, now);
            return { ...output, incident: incident?.id ?? null, segments: incident
                ? output.segments.map(segment => ({ ...segment, sellable: 0, cause: 'fault' })) : output.segments };
        },
    },
    {
        path: /^\/meter-reports\/missing$/,
        execute: ({ state, actor, params, now }) => {
            if (actor.role === 'supplier') {
                return reception(state, actor.id, now);
            }
            allow(actor, 'dispatcher', 'finance');
            const supplier = input.identifier(input.field(params, 'supplier'), '供应方');
            return reception(state, supplier, now);
        },
    },
    {
        path: /^\/operations\/reconcile$/,
        execute: ({ state, actor, params }) => {
            allow(actor, 'finance');
            const window = input.window({ start: input.field(params, 'start'), end: input.field(params, 'end') });
            return reconciliation(state, window, input.page(params, 'limit', 30, 1, 100),
                input.optionalId(input.field(params, 'after'), '游标'),
                input.optionalId(input.field(params, 'supplier'), '供应方'));
        },
    },
    {
        path: /^\/operations\/pending$/,
        execute: ({ state, actor, now, params }) => {
            allow(actor, 'dispatcher', 'finance', 'supplier');
            const supplier = actor.role === 'supplier' ? actor.id : input.optionalId(input.field(params, 'supplier'), '供应方');
            return readback.pending(state, now, supplier);
        },
    },
    {
        path: /^\/operations\/audit$/,
        execute: ({ store, actor, params }) => {
            allow(actor, 'dispatcher', 'finance');
            return store.audit(input.page(params, 'after', 0, 0, Number.MAX_SAFE_INTEGER),
                input.page(params, 'limit', 30, 1, 100), input.optionalId(input.field(params, 'subject'), '业务记录'));
        },
    },
];
