// TJ Shop: totals and profit for an order, worked out in cents with the shop's rules.
// Shop supplies 5% of labour + parts (capped), EPA 2.4% of parts, GST 5%, PST 7%.
// Customer settings win (tax exempt, no supplies, a discount).

import type { Row } from './db.js';

export interface ShopSettings {
  name: string;
  laborRateCents: number;        // $180/h
  partsDivisor: number;          // retail = cost / 0.55 when no price is given
  suppliesPercent: number;       // of labour + parts
  suppliesCapCents: number;      // 0 = no cap
  epaPercent: number;            // of parts
  gstPercent: number;
  pstPercent: number;
  tireLevyCents: number;         // BC: $7 a new tire, its own line, no markup
  firstOrderNumber: number;
  timeZone: string;
}

export const DEFAULT_SETTINGS: ShopSettings = {
  name: 'TJ Auto Group',
  laborRateCents: 18000,
  partsDivisor: 0.55,
  suppliesPercent: 5,
  suppliesCapCents: 5999,
  epaPercent: 2.4,
  gstPercent: 5,
  pstPercent: 7,
  tireLevyCents: 700,
  firstOrderNumber: 100001,
  timeZone: 'America/Vancouver',
};

const n = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const pct = (cents: number, p: number): number => Math.round(cents * p / 100);
const off = (cents: number, discountPercent: unknown): number => cents - pct(cents, Math.min(100, Math.max(0, n(discountPercent))));

/** Retail price of a part or tire: its own price, or cost / 0.55. */
export function retailOf(line: Row, s: ShopSettings): number {
  if (line.retailCostCents != null) return Math.round(n(line.retailCostCents));
  const cost = n(line.wholesaleCostCents);
  return cost > 0 ? Math.round(cost / s.partsDivisor) : 0;
}

export interface Lines { labors: Row[]; parts: Row[]; tires: Row[]; fees: Row[]; subcontracts: Row[] }

export interface ServiceTotals {
  calculatedLaborCents: number; calculatedPartsCents: number; calculatedTiresCents: number;
  calculatedFeeCents: number; calculatedSubcontractsCents: number; totalCents: number; laborHours: number;
  cost: { labor: number; parts: number; tires: number; subcontracts: number };
  gross: { labor: number; parts: number; tires: number; subcontracts: number };
}

/** One job (service): what each kind of line adds up to, before order-level fees and tax. */
export function serviceTotals(l: Lines, s: ShopSettings, base = 0): ServiceTotals {
  let labor = 0, parts = 0, tires = 0, fees = 0, subs = 0, hours = 0;
  const cost = { labor: 0, parts: 0, tires: 0, subcontracts: 0 }, gross = { labor: 0, parts: 0, tires: 0, subcontracts: 0 };
  for (const x of l.labors) {
    const h = n(x.hours), rate = x.rateCents != null ? n(x.rateCents) : s.laborRateCents;
    const g = x.flatPriceCents != null ? Math.round(n(x.flatPriceCents)) : Math.round(h * rate);
    gross.labor += g; labor += off(g, x.discountPercent); hours += h;
    cost.labor += Math.round(h * n(x.costRateCents));
  }
  for (const x of l.parts) {
    const q = n(x.quantity, 1), g = Math.round(q * retailOf(x, s));
    gross.parts += g; parts += off(g, x.discountPercent); cost.parts += Math.round(q * n(x.wholesaleCostCents));
  }
  for (const x of l.tires) {
    const q = n(x.quantity, 1), g = Math.round(q * retailOf(x, s));
    gross.tires += g; tires += off(g, x.discountPercent); cost.tires += Math.round(q * n(x.wholesaleCostCents));
  }
  for (const x of l.subcontracts) {
    const g = Math.round(n(x.retailCostCents));
    gross.subcontracts += g; subs += off(g, x.discountPercent); cost.subcontracts += Math.round(n(x.costCents));
  }
  for (const x of l.fees) fees += x.percent != null ? pct(base || labor + parts, n(x.percent)) : Math.round(n(x.amountCents) * n(x.quantity, 1));
  return {
    calculatedLaborCents: labor, calculatedPartsCents: parts, calculatedTiresCents: tires, calculatedFeeCents: fees,
    calculatedSubcontractsCents: subs, totalCents: labor + parts + tires + fees + subs, laborHours: Math.round(hours * 100) / 100, cost, gross,
  };
}

/** A job counts toward the total unless the customer declined it or it was deleted. */
export const counts = (svc: Row): boolean => svc.deleted !== true && svc.authorizationStatus !== 'Declined';

export interface OrderTotals {
  laborCents: number; partsCents: number; tiresCents: number; feesCents: number; subcontractsCents: number;
  discountCents: number; shopSuppliesCents: number; epaCents: number; gstCents: number; pstCents: number; taxCents: number;
  subtotalCents: number; totalCostCents: number; paidCostCents: number; remainingCostCents: number;
  totalLaborHours: number; recommendedCostCents: number; declinedCostCents: number;
  profitability: Row;
}

/** Whole-order totals. `customer` settings win: taxExempt / gstExempt / pstExempt / noShopSupplies / noEpa / discountPercent. */
export function orderTotals(order: Row, jobs: { service: Row; lines: Lines }[], s: ShopSettings, customer: Row = {}, payments: Row[] = []): OrderTotals {
  let labor = 0, parts = 0, tires = 0, fees = 0, subs = 0, hours = 0, recommended = 0, declined = 0;
  const cost = { labor: 0, parts: 0, tires: 0, subcontracts: 0 }, gross = { labor: 0, parts: 0, tires: 0, subcontracts: 0 };
  for (const j of jobs) {
    const t = serviceTotals(j.lines, s);
    if (!counts(j.service)) { if (j.service.authorizationStatus === 'Declined') declined += t.totalCents; continue; }
    if (j.service.recommended === true && j.service.authorizationStatus !== 'Authorized') recommended += t.totalCents;
    labor += t.calculatedLaborCents; parts += t.calculatedPartsCents; tires += t.calculatedTiresCents;
    fees += t.calculatedFeeCents; subs += t.calculatedSubcontractsCents; hours += t.laborHours;
    for (const k of ['labor', 'parts', 'tires', 'subcontracts'] as const) { cost[k] += t.cost[k]; gross[k] += t.gross[k]; }
  }
  const lineDiscount = (gross.labor - labor) + (gross.parts - parts) + (gross.tires - tires) + (gross.subcontracts - subs);

  // Order discount: a percent (customer's wins when larger) or a fixed amount, off labour, parts, tires and sublets.
  const dPct = Math.max(n(order.discountPercent), n(customer.discountPercent));
  const discountable = labor + parts + tires + subs;
  const discount = Math.min(discountable, n(order.discountCents) > 0 ? Math.round(n(order.discountCents)) : pct(discountable, dPct));
  const share = (x: number) => (discountable ? Math.round(discount * x / discountable) : 0);

  const ov = (k: string, d: number) => (order[k] != null ? n(order[k]) : d);
  let supplies = customer.noShopSupplies === true || order.shopSuppliesDisabled === true ? 0 : pct(labor + parts, ov('shopSuppliesPercent', s.suppliesPercent));
  const cap = ov('shopSuppliesCapCents', s.suppliesCapCents);
  if (cap > 0) supplies = Math.min(supplies, cap);
  const epa = customer.noEpa === true || order.epaDisabled === true ? 0 : pct(parts, ov('epaPercent', s.epaPercent));

  const subtotal = labor + parts + tires + fees + subs - discount + supplies + epa;
  const exempt = customer.taxExempt === true || order.taxExempt === true;
  const gst = exempt || customer.gstExempt === true ? 0 : pct(subtotal, ov('gstPercent', s.gstPercent));
  const pst = exempt || customer.pstExempt === true ? 0 : pct(subtotal, ov('pstPercent', s.pstPercent));
  const total = subtotal + gst + pst;
  const paid = payments.filter((p) => p.deleted !== true && p.status !== 'Failed' && p.status !== 'Voided').reduce((a, p) => a + n(p.amountCents) * (p.transactionType === 'Refund' ? -1 : 1), 0);

  const part = (k: 'labor' | 'parts' | 'tires' | 'subcontracts', net: number) => {
    const d = (gross[k] - net) + share(net);
    return { retailCents: gross[k], wholesaleCents: cost[k], discountCents: d, profitCents: gross[k] - d - cost[k] };
  };
  const p = { labor: part('labor', labor), parts: part('parts', parts), tires: part('tires', tires), subcontracts: part('subcontracts', subs) };
  const totalDiscount = lineDiscount + discount;
  return {
    laborCents: labor, partsCents: parts, tiresCents: tires, feesCents: fees, subcontractsCents: subs,
    discountCents: discount, shopSuppliesCents: supplies, epaCents: epa, gstCents: gst, pstCents: pst, taxCents: gst + pst,
    subtotalCents: subtotal, totalCostCents: total, paidCostCents: paid, remainingCostCents: total - paid,
    totalLaborHours: Math.round(hours * 100) / 100, recommendedCostCents: recommended, declinedCostCents: declined,
    profitability: {
      ...p, totalDiscountCents: totalDiscount,
      totalProfitCents: p.labor.profitCents + p.parts.profitCents + p.tires.profitCents + p.subcontracts.profitCents + fees + supplies + epa,
    },
  };
}
