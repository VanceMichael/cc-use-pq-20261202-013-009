import { conflict, invalid, lookup, unique, type Minute, type Window } from '../core.js';
import type { Price } from '../billing/tariffs.js';
import type { Profile } from '../inventory/pools.js';
import type { MeteringMode } from '../metering/usage.js';

export interface Request extends Window {
    id: string;
    tenant: string;
    poolId: string;
    units: number;
    timeout: number;
    maximum: number;
    voucherId?: string;
    dualMetering?: boolean;
}

export interface Offer extends Request {
    supplier: string;
    region: string;
    profile: Profile;
    phase: 'offered' | 'expired' | 'voided' | 'confirmed';
    createdAt: Minute;
    expiresAt: Minute;
    price: Price;
    reason?: string;
}

export type OrderStatus = 'reserved' | 'running' | 'awaiting_usage' | 'reconciliation_pending' | 'settled';

export interface Order extends Window {
    id: string;
    tenant: string;
    poolId: string;
    supplier: string;
    region: string;
    units: number;
    confirmedAt: Minute;
    price: Price;
    status: OrderStatus;
    meteringMode: MeteringMode;
    effectiveStart?: Minute;
    effectiveEnd?: Minute;
    outcome?: 'finished' | 'cancelled' | 'no_show' | 'fault';
    incidentId?: string;
    reconcileDueAt?: Minute;
    invoice?: Invoice;
}

export interface InvoiceLine extends Window {
    basis: 'reported' | 'concluded';
    unitMinutes: number;
    hallReceipts: string[];
    deviceReceipts: string[];
    conclusionId?: string;
    reason?: string;
}

export interface Invoice {
    receipt: string;
    at: Minute;
    usage: number;
    fee: number;
    rate: number;
    metered: number;
    total: number;
    voucher: number;
    wallet: number;
    lines?: InvoiceLine[];
}

export function quoteById(quotes: Record<string, Offer>, id: string) {
    return lookup(quotes, id, '报价');
}

export function orderById(orders: Record<string, Order>, id: string) {
    return lookup(orders, id, '订单');
}

export function recordQuote(quotes: Record<string, Offer>, request: Request, price: Price,
    catalog: Pick<Offer, 'region' | 'profile' | 'supplier'>, now: Minute): Offer {
    unique(quotes, request.id, '报价');
    if (price.ceiling > request.maximum) {
        invalid('price_ceiling', '租用金额高于企业接受的上限');
    }
    const item: Offer = {
        ...request,
        ...catalog,
        price,
        phase: 'offered',
        createdAt: now,
        expiresAt: Math.min(now + request.timeout, request.start),
    };
    quotes[item.id] = item;
    return item;
}

export function requireLive(offer: Offer, now: Minute): void {
    if (offer.phase !== 'offered' || offer.expiresAt <= now) {
        conflict('offer_inactive', '报价已失效或已确认，不可再次承诺');
    }
}

export function voidOffer(offer: Offer, now: Minute, cause: string): void {
    if (offer.phase !== 'offered') {
        conflict('offer_final', '只可关闭尚未确认的报价');
    }
    offer.phase = offer.expiresAt <= now ? 'expired' : 'voided';
    offer.reason = offer.phase === 'expired' ? '报价届期' : cause;
}

export function sign(orders: Record<string, Order>, offer: Offer, now: Minute): Order {
    requireLive(offer, now);
    unique(orders, offer.id, '订单');
    const order: Order = {
        id: offer.id,
        tenant: offer.tenant,
        poolId: offer.poolId,
        supplier: offer.supplier,
        region: offer.region,
        start: offer.start,
        end: offer.end,
        units: offer.units,
        confirmedAt: now,
        price: offer.price,
        status: 'reserved',
        meteringMode: offer.dualMetering ? 'dual' : 'single',
    };
    orders[order.id] = order;
    offer.phase = 'confirmed';
    return order;
}

export function enter(order: Order, now: Minute): void {
    if (order.status !== 'reserved' || now < order.start || now >= order.end) {
        conflict('cannot_start', '只能在确认租用的服务时段内登记开始');
    }
    order.status = 'running';
    order.effectiveStart = now;
}

export function finish(order: Order, now: Minute): void {
    if (order.status !== 'running') {
        conflict('cannot_stop', '租用尚未开始或已结束');
    }
    order.status = 'awaiting_usage';
    order.outcome = 'finished';
    order.effectiveEnd = Math.min(now, order.end);
}

export function cancel(order: Order, now: Minute): void {
    if (order.status !== 'reserved') {
        conflict('cannot_cancel', '只有尚未开始的预约可取消或认定未到场');
    }
    if (now >= order.start && now < order.end) {
        conflict('in_service_window', '所选租用已经进入服务窗口，须等到窗口结束后处理未到场');
    }
    order.status = 'awaiting_usage';
    order.outcome = now < order.start ? 'cancelled' : 'no_show';
    order.effectiveEnd = Math.min(now, order.end);
}

export function close(order: Order, invoice: Invoice): Order {
    if (order.status !== 'awaiting_usage') {
        conflict('order_not_invoiceable', '该账单没有处于可结算状态');
    }
    order.status = 'settled';
    order.invoice = invoice;
    return order;
}

export function viewOffer(offer: Offer, now: Minute) {
    const effectivePhase = offer.phase === 'offered' && offer.expiresAt <= now ? 'expired' : offer.phase;
    return { ...offer, effectivePhase };
}
