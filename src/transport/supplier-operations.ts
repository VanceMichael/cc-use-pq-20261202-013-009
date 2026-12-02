import { allow, conflict, lookup, owns } from '../core.js';
import { report, restore, faultForTermination, activeIncident, poolHistory } from '../inventory/incidents.js';
import { getPool } from '../inventory/pools.js';
import { orderById } from '../orders/contracts.js';
import { retireOffers, terminateForFault } from '../orders/workflow.js';
import type { Route } from './mutations.js';
import type { QueryRoute } from './queries.js';
import * as input from './input.js';

export const supplierMutations: Route[] = [
    {
        path: /^\/pools\/([^/]+)\/incidents$/,
        action: 'report_incident',
        execute: ({ state, actor, ids, data, now }) => {
            const pool = getPool(state.inventory, ids[0]);
            owns(actor, 'supplier', pool.supplier);
            const { incident, affected, offers } = report(state, pool, {
                id: input.identifier(data.id, '事故编号'),
                title: input.explanation(data.title, '影响说明'),
                observed: input.time(data.observed, '观察时间'),
            }, now);
            return { incident, affected, revoked: retireOffers(state, offers, '资源池故障', now) };
        },
    },
    {
        path: /^\/pools\/([^/]+)\/incidents\/([^/]+)\/restore$/,
        action: 'restore_pool',
        execute: ({ state, actor, ids, data, now }) => {
            const pool = getPool(state.inventory, ids[0]);
            owns(actor, 'supplier', pool.supplier);
            return restore(state, pool.id, ids[1], input.explanation(data.explanation, '恢复依据'), now);
        },
    },
    {
        path: /^\/orders\/([^/]+)\/close-fault$/,
        action: 'close_fault',
        execute: ({ state, actor, ids, data, now }) => {
            const order = orderById(state.orders, ids[0]);
            if (actor.role !== 'dispatcher') {
                owns(actor, 'supplier', order.supplier);
            }
            const incidentId = input.identifier(data.incidentId, '故障编号');
            const incident = faultForTermination(state, order, incidentId);
            if (order.status === 'running') {
                const meter = lookup(state.meters, order.id, '计量记录');
                if (meter.readings.some(r => r.end > incident.observed)) {
                    conflict('fault_conflicts_reading', '已报告的用量跨过故障时刻，先核对原有计量');
                }
            }
            return terminateForFault(state, order, incident, now);
        },
    },
];

export const supplierQueries: QueryRoute[] = [
    {
        path: /^\/pools\/([^/]+)\/incidents$/,
        execute: ({ state, actor, ids, params }) => {
            const pool = getPool(state.inventory, ids[0]);
            if (actor.role === 'supplier') {
                owns(actor, 'supplier', pool.supplier);
            } else {
                allow(actor, 'dispatcher', 'finance');
            }
            const before = input.field(params, 'before');
            return {
                active: activeIncident(state, pool.id)?.id ?? null,
                ...poolHistory(state, pool.id, input.page(params, 'limit', 30, 1, 100),
                    before === undefined ? undefined : input.time(before, '查询开始前')),
            };
        },
    },
];
