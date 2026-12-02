import { duration, Problem, validWindow, type Minute, type Window } from '../core.js';
import { availability, type Profile } from '../inventory/pools.js';
import { activeIncident } from '../inventory/incidents.js';
import { forecast } from '../inventory/forecast.js';
import { offers, priceFor } from '../billing/tariffs.js';
import { affordability } from '../billing/ledger.js';
import type { State } from '../store.js';

interface Request extends Window {
    profile: Profile;
    tenant: string;
    units: number;
    minutes: number;
    region?: string;
    voucherId?: string;
    maximum: number;
}

interface Option extends Window {
    poolId: string;
    region: string;
    ceiling: number;
    voucherHold: number;
    walletHold: number;
}

function windowBeginnings(state: State, poolId: string, request: Request, now: Minute): Minute[] {
    const pool = state.inventory.pools[poolId];
    const segments = forecast(state.inventory, pool, request, now).segments;
    const tariffs = offers(state.tariffs, pool.id, now);
    // Availability or price can only improve when a segment or tariff begins.
    return [...new Set([...segments.map(part => part.start), ...tariffs.map(item => item.start), request.start])]
        .filter(point => point >= now && point >= request.start && point + request.minutes <= request.end)
        .sort((a, b) => a - b);
}

export function alternatives(state: State, request: Request, now: Minute) {
    validWindow(request, 7 * 1440);
    if (request.minutes > duration(request) || request.end <= now) {
        return { options: [], rejected: [] };
    }
    const options: Option[] = [];
    const rejected: { poolId: string; causes: string[] }[] = [];
    for (const pool of Object.values(state.inventory.pools).sort((a, b) => a.id.localeCompare(b.id))) {
        if (pool.profile !== request.profile || (request.region && pool.region !== request.region)) {
            continue;
        }
        const failures = new Set<string>();
        let found = false;
        if (activeIncident(state, pool.id)) {
            rejected.push({ poolId: pool.id, causes: ['pool_fault'] });
            continue;
        }
        if (pool.state === 'draining') {
            rejected.push({ poolId: pool.id, causes: ['pool_draining'] });
            continue;
        }
        const points = windowBeginnings(state, pool.id, request, now);
        if (!points.length) {
            failures.add('not_enough_time');
        }
        for (const start of points) {
            const window = { start, end: start + request.minutes };
            if (availability(state.inventory, pool, window, now) < request.units) {
                failures.add('capacity');
                continue;
            }
            try {
                const price = priceFor(state.tariffs, pool.id, window, request.units);
                if (price.ceiling > request.maximum) {
                    failures.add('price_ceiling');
                    continue;
                }
                const funds = affordability(state.ledger, request.tenant, pool.region, window.end,
                    price.ceiling, now, request.voucherId);
                options.push({ ...window, ...funds, poolId: pool.id, region: pool.region, ceiling: price.ceiling });
                found = true;
            } catch (error) {
                if (!(error instanceof Problem)) {
                    throw error;
                }
                failures.add(error.code);
            }
        }
        if (!found) {
            rejected.push({ poolId: pool.id, causes: [...failures].sort() });
        }
    }
    options.sort((a, b) => a.ceiling - b.ceiling || a.start - b.start || a.poolId.localeCompare(b.poolId));
    return { options: options.slice(0, 20), rejected };
}
