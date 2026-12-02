import { conflict, intersects, invalid, lookup, unique, type Minute, type Window } from '../core.js';
import type { Pool } from './pools.js';
import type { Order } from '../orders/contracts.js';
import type { State } from '../store.js';

export interface Incident {
    id: string;
    poolId: string;
    title: string;
    observed: Minute;
    reportedAt: Minute;
    clearedAt?: Minute;
    explanation?: string;
}

interface IncidentInput {
    id: string;
    title: string;
    observed: Minute;
}

export function activeIncident(state: State, pool: string): Incident | undefined {
    return Object.values(state.incidents).find(item => item.poolId === pool && item.clearedAt === undefined);
}

export function report(state: State, pool: Pool, input: IncidentInput, now: Minute) {
    unique(state.incidents, input.id, '故障');
    if (activeIncident(state, pool.id)) {
        conflict('incident_active', '该池已有未恢复故障，请沿原记录跟进');
    }
    if (input.observed > now || input.observed < now - 1440) {
        invalid('observation_time', '故障须在发现后一天内登记，不得登记未来观察时间');
    }
    const incident: Incident = {
        ...input,
        poolId: pool.id,
        reportedAt: now,
    };
    state.incidents[incident.id] = incident;
    const affected = Object.values(state.orders)
        .filter(order => order.poolId === pool.id && order.end > input.observed && order.status !== 'settled')
        .map(order => order.id).sort();
    const offers = Object.values(state.quotes)
        .filter(offer => offer.poolId === pool.id && offer.phase === 'offered').map(offer => offer.id).sort();
    return { incident, affected, offers };
}

export function restore(state: State, pool: string, incidentId: string, explanation: string, now: Minute) {
    const incident = lookup(state.incidents, incidentId, '故障');
    if (incident.poolId !== pool || incident.clearedAt !== undefined || incident.reportedAt > now) {
        conflict('incident_state', '当前资源池没有可关闭的指定故障');
    }
    incident.clearedAt = now;
    incident.explanation = explanation;
    return incident;
}

function physicallyAffected(incident: Incident, order: Order): boolean {
    const outage: Window = { start: incident.observed, end: incident.clearedAt ?? Number.MAX_SAFE_INTEGER };
    return order.poolId === incident.poolId && intersects(outage, order);
}

export function faultForTermination(state: State, order: Order, incidentId: string): Incident {
    const incident = lookup(state.incidents, incidentId, '故障');
    if (!physicallyAffected(incident, order)) {
        conflict('wrong_incident', '所选故障未覆盖该订单预定的服务窗口');
    }
    // This path closes a current service, never retroactively changes a bill.
    if (order.status !== 'reserved' && order.status !== 'running') {
        conflict('incident_order_closed', '该订单已结束，不能改成因故障中止');
    }
    return incident;
}

export function poolHistory(state: State, poolId: string, limit: number, endingBefore?: Minute) {
    const incidents = Object.values(state.incidents)
        .filter(item => item.poolId === poolId && (endingBefore === undefined || item.reportedAt < endingBefore))
        .sort((a, b) => b.reportedAt - a.reportedAt || a.id.localeCompare(b.id));
    return {
        incidents: incidents.slice(0, limit).map(incident => ({
            ...incident,
            open: incident.clearedAt === undefined,
            linkedClosures: Object.values(state.orders)
                .filter(order => order.incidentId === incident.id)
                .map(order => ({ id: order.id, billedMinutes: order.invoice?.usage ?? null }))
                .sort((a, b) => a.id.localeCompare(b.id)),
        })),
        total: incidents.length,
    };
}
