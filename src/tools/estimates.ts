// Estimate building: line items on order services, and a one-call estimate builder.
//
// Endpoints (shopmonkey.dev):
//   POST /order                                         create order
//   POST /order/:orderId/service          (array body)  add services (canned or custom)
//   GET  /order/:orderId/service                        list services
//   POST /order/:orderId/service/:serviceId/labor       add labor
//   PUT  /order/:orderId/service/:serviceId/labor/:id   update labor (rateCents lives here only)
//   POST /order/:orderId/service/:serviceId/part        add part
//
// Money is taken in DOLLARS from the caller and sent as integer cents.
import { orderIdForNumber } from './history.js';
import { rebaseline, loadLibrary } from './library.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, sanitizePathParam, getDefaultLocationId } from '../client.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { toCents } from './inventory.js';
import { logEstimate } from './library.js';

type Row = Record<string, unknown>;

/**
 * Shop labor rule for researched / book times:
 *   minimum 1.0h, round UP to the next 0.5h, then add overhead by tier.
 * Ranges the shop gave: 1-2h +0.4, 2-3h +0.8, 3-4h +1.0, 4-5h +1.5, 6-8h +2.0, 9-11h +3.0.
 * Gaps between those ranges (5.5h, 8.5h) take the lower tier; over 11h takes +3.0 and is flagged.
 */
export const OVERHEAD_TIERS: Array<{ upTo: number; add: number }> = [
  { upTo: 2, add: 0.4 },
  { upTo: 3, add: 0.8 },
  { upTo: 4, add: 1.0 },
  { upTo: 5.5, add: 1.5 },
  { upTo: 8.5, add: 2.0 },
  { upTo: Infinity, add: 3.0 },
];

export function shopLaborHours(bookHours: number): { bookHours: number; rounded: number; overhead: number; billedHours: number; note?: string } {
  if (!Number.isFinite(bookHours) || bookHours < 0) throw new Error(`book hours must be a positive number (got ${String(bookHours)})`);
  const rounded = Math.max(1, Math.ceil(bookHours * 2 - 1e-9) / 2);
  const tier = OVERHEAD_TIERS.find((t) => rounded <= t.upTo)!;
  const billedHours = Math.round((rounded + tier.add) * 10) / 10;
  return {
    bookHours,
    rounded,
    overhead: tier.add,
    billedHours,
    note: rounded > 11 ? 'Over 11h: +3.0h applied; confirm with the shop.' : undefined,
  };
}

const laborSchema = {
  type: 'object' as const,
  properties: {
    name: { type: 'string', description: 'Labor description, e.g. "Replace front pads and rotors"' },
    hours: { type: 'number', description: 'Billed hours, used exactly as given (e.g. copied from a past invoice). Give this OR bookHours.' },
    bookHours: { type: 'number', description: 'Researched / labor-guide time. The shop rule is applied: min 1h, round up to 0.5h, plus overhead. Give this OR hours.' },
    rateDollars: { type: 'number', description: 'Hourly rate in dollars. Omit to use the shop default rate.' },
    technicianId: { type: 'string', description: 'Technician (user) ID, optional' },
    note: { type: 'string' },
    taxableGST: { type: 'boolean', description: 'Charge GST (Canada). Omit to use the shop default.' },
    taxablePST: { type: 'boolean', description: 'Charge PST (Canada). Omit to use the shop default.' },
    taxableHST: { type: 'boolean', description: 'Charge HST (Canada). Omit to use the shop default.' },
  },
  required: ['name'],
};

const partSchema = {
  type: 'object' as const,
  properties: {
    name: { type: 'string', description: 'Part name' },
    partNumber: { type: 'string' },
    quantity: { type: 'number', description: 'Quantity (default 1)' },
    retailPriceDollars: { type: 'number', description: 'Price per unit charged to the customer, in dollars' },
    wholesaleCostDollars: { type: 'number', description: 'Shop cost per unit, in dollars' },
    inventoryPartId: { type: 'string', description: 'Link to an inventory part (from search_parts) so stock is tracked' },
    note: { type: 'string' },
    priceEstimated: { type: 'boolean', description: 'True when the price is a rough researched estimate (not from a past invoice or supplier). Adds "Price estimated — verify when ordering" to the line note.' },
    taxableGST: { type: 'boolean', description: 'Charge GST (Canada). Omit to use the shop default.' },
    taxablePST: { type: 'boolean', description: 'Charge PST (Canada). Omit to use the shop default.' },
    taxableHST: { type: 'boolean', description: 'Charge HST (Canada). Omit to use the shop default.' },
  },
  required: ['name'],
};

export const definitions: Tool[] = [
  {
    name: 'delete_from_order',
    description: 'Remove a whole service, or one labour, part, tire or fee line from it, on an estimate or work order (or an unlocked, unpaid invoice). Cannot be undone. Paid or locked invoices are refused. Use ids from find_order_by_number.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string' },
        serviceId: { type: 'string' },
        itemType: { type: 'string', enum: ['service', 'labor', 'part', 'tire', 'fee'], description: 'service removes the whole service with all its lines' },
        itemId: { type: 'string', description: 'The line id (not needed for itemType service)' },
      },
      required: ['orderId', 'serviceId', 'itemType'],
    },
  },
  {
    name: 'find_order_by_number',
    description: 'Open an existing estimate, work order or invoice by its number (e.g. 5458): status, customer, vehicle, total, whether it can be changed, and every service with its labour, part and tire lines (with ids for editing).',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object' as const, properties: { number: { type: 'string', description: 'The order number shown in Shopmonkey, e.g. "5458"' } }, required: ['number'] },
  },
  {
    name: 'add_services_to_order',
    description: 'Add services (canned or custom, with labour and part lines, same format as create_estimate) to an EXISTING estimate or work order, or to an unlocked, unpaid invoice. Paid or locked invoices are refused. Customer overrides apply.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string' },
        services: { type: 'array', items: { type: 'object', properties: {
          cannedServiceId: { type: 'string' }, name: { type: 'string' }, note: { type: 'string' }, recommended: { type: 'boolean' },
          labor: { type: 'array', items: { type: 'object' } }, parts: { type: 'array', items: { type: 'object' } } } } },
      },
      required: ['orderId', 'services'],
    },
  },
  {
    name: 'add_labor_to_service',
    description: 'Add a labor line to a service on a work order or estimate. Hours as a number; rate in DOLLARS per hour (omit for the shop default). The order\'s customer is checked: tax exemptions are enforced and a customer-specific labor rate is kept.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'Work order / estimate ID' },
        serviceId: { type: 'string', description: 'Service ID on that order (from list_services)' },
        ...laborSchema.properties,
      },
      required: ['orderId', 'serviceId', 'name'],
    },
  },
  {
    name: 'add_part_to_service',
    description: 'Add a part line to a service on a work order or estimate. Prices in DOLLARS per unit. Pass inventoryPartId to link a stocked part. The order\'s customer is checked and their tax exemptions are enforced.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'Work order / estimate ID' },
        serviceId: { type: 'string', description: 'Service ID on that order (from list_services)' },
        ...partSchema.properties,
      },
      required: ['orderId', 'serviceId', 'name'],
    },
  },
  {
    name: 'create_estimate',
    description:
      'Build a complete estimate in one call: creates the order for a customer and vehicle, then adds each service — either a canned service (cannedServiceId, copied with its labor/parts/fees) or a custom service with labor and part lines. ' +
      'Look up the customer, vehicle and canned services first, show the user the planned estimate and get a yes before calling this. ' +
      'Reads the customer first and enforces their Shopmonkey overrides: GST/PST/HST exemptions are forced onto every added line, a customer-specific labor rate is kept instead of the shop rate, and a customer discount % is checked on the finished estimate (set if missing, and flagged if it cannot be confirmed). ' +
      'Returns the new order and a step-by-step log; if a step fails, the steps before it are kept and the log says what is missing.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        customerId: { type: 'string', description: 'Customer ID (from search_customers)' },
        vehicleId: { type: 'string', description: 'Vehicle ID (from list_vehicles_for_customer or lookup_vehicle_by_vin)' },
        name: { type: 'string', description: 'Estimate title, e.g. "Front brakes + oil change"' },
        complaint: { type: 'string', description: "Customer's concern in their words" },
        recommendation: { type: 'string', description: 'Shop recommendation' },
        locationId: { type: 'string', description: 'Location ID (multi-location shops). Defaults to SHOPMONKEY_LOCATION_ID.' },
        request: { type: 'string', description: 'What the shop asked for, in their words (saved to the estimate library)' },
        summary: { type: 'string', description: 'How it was priced: past invoices used, labor source + confidence, estimated part prices, add-ons and why (saved to the estimate library)' },
        sources: { type: 'array', items: { type: 'string' }, description: 'Invoice numbers, websites or data sources used' },
        services: {
          type: 'array',
          description: 'Services to add, in order',
          items: {
            type: 'object',
            properties: {
              cannedServiceId: { type: 'string', description: 'Copy this canned service (its own labor/parts/fees come with it)' },
              name: { type: 'string', description: 'Name for a custom service (required when no cannedServiceId)' },
              note: { type: 'string', description: 'Service note shown on the estimate' },
              recommended: { type: 'boolean', description: 'Add-on the customer can approve or decline separately (e.g. brake fluid flush with brakes). Marked Recommended in Shopmonkey.' },
              labor: { type: 'array', items: laborSchema, description: 'Extra labor lines to add to this service' },
              parts: { type: 'array', items: partSchema, description: 'Extra part lines to add to this service' },
            },
          },
        },
      },
      required: ['customerId', 'vehicleId', 'services'],
    },
  },
  {
    name: 'calculate_labor_hours',
    description: 'Apply the shop labor rule to a researched or labor-guide time: minimum 1h, round up to the next 0.5h, then add overhead (1-2h +0.4, 2-3h +0.8, 3-4h +1, 4-5h +1.5, 6-8h +2, 9-11h +3). Use it to show the billed hours before building an estimate. Times copied from past invoices are used as-is, without this rule.',
    inputSchema: {
      type: 'object' as const,
      properties: { bookHours: { type: 'number', description: 'Researched / book labor time in hours' } },
      required: ['bookHours'],
    },
  },
  {
    name: 'update_part_on_service',
    description: 'Change a part line already on an estimate or work order (e.g. after copying a canned oil change, set the part name to the exact oil spec and the quantity to the capacity). Prices in DOLLARS. Get the line ids from list_services.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string' },
        serviceId: { type: 'string' },
        partId: { type: 'string', description: 'The part line id (from list_services)' },
        name: { type: 'string', description: 'New part name, e.g. "0W-20 Full Synthetic Motor Oil (dexos1 Gen 3)"' },
        quantity: { type: 'number', description: 'New quantity, e.g. oil capacity in litres' },
        partNumber: { type: 'string' },
        retailPriceDollars: { type: 'number', description: 'Price per unit to the customer' },
        wholesaleCostDollars: { type: 'number', description: 'Shop cost per unit' },
        note: { type: 'string' },
      },
      required: ['orderId', 'serviceId', 'partId'],
    },
  },
  {
    name: 'update_labor_on_service',
    description: 'Change a labor line already on an estimate or work order: name, hours (exact) or bookHours (shop rule applied), rate in DOLLARS, note. Get the line ids from list_services.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string' },
        serviceId: { type: 'string' },
        laborId: { type: 'string', description: 'The labor line id (from list_services)' },
        name: { type: 'string' },
        hours: { type: 'number', description: 'Billed hours, exactly' },
        bookHours: { type: 'number', description: 'Researched time; shop rule applied' },
        rateDollars: { type: 'number' },
        note: { type: 'string' },
      },
      required: ['orderId', 'serviceId', 'laborId'],
    },
  },
];

function err(text: string) {
  return { content: [{ type: 'text', text: `Error: ${text}` }], isError: true };
}

function ok(payload: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

const TAX_FLAGS = ['taxableGST', 'taxablePST', 'taxableHST'];
function copyTaxFlags(src: Row, body: Row): void {
  for (const k of TAX_FLAGS) if (typeof src[k] === 'boolean') body[k] = src[k];
}

/** Per-customer settings in Shopmonkey that must win over shop defaults. */
type Overrides = {
  customerId: string;
  gstExempt: boolean;
  pstExempt: boolean;
  hstExempt: boolean;
  discountPercent: number;
  laborRateId?: string;
  laborMatrixId?: string;
  pricingMatrixId?: string;
};

async function customerOverrides(customerId: string): Promise<Overrides> {
  const c = await shopmonkeyRequest<Row>('GET', `/customer/${sanitizePathParam(customerId)}`);
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return {
    customerId,
    gstExempt: c.gstExempt === true,
    pstExempt: c.pstExempt === true,
    hstExempt: c.hstExempt === true,
    discountPercent: typeof c.discountPercent === 'number' ? c.discountPercent : 0,
    laborRateId: str(c.laborRateId),
    laborMatrixId: str(c.laborMatrixId),
    pricingMatrixId: str(c.pricingMatrixId),
  };
}

async function overridesForOrder(orderId: string): Promise<Overrides | undefined> {
  const order = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(orderId)}`);
  return order.customerId ? customerOverrides(String(order.customerId)) : undefined;
}

/** A customer's tax exemption always beats whatever the line asked for. */
function applyExemptions(body: Row, o?: Overrides): string[] {
  const forced: string[] = [];
  if (!o) return forced;
  if (o.gstExempt) { body.taxableGST = false; forced.push('GST exempt'); }
  if (o.pstExempt) { body.taxablePST = false; forced.push('PST exempt'); }
  if (o.hstExempt) { body.taxableHST = false; forced.push('HST exempt'); }
  return forced;
}

function overrideSummary(o: Overrides): Row {
  return {
    gstExempt: o.gstExempt,
    pstExempt: o.pstExempt,
    hstExempt: o.hstExempt,
    discountPercent: o.discountPercent,
    customLaborRate: Boolean(o.laborRateId || o.laborMatrixId),
    customPricingMatrix: Boolean(o.pricingMatrixId),
  };
}

function servicePath(orderId: string, serviceId: string): string {
  return `/order/${sanitizePathParam(orderId)}/service/${sanitizePathParam(serviceId)}`;
}

async function addLabor(orderId: string, serviceId: string, l: Row, o?: Overrides): Promise<Row> {
  if (!l.name) throw new Error('labor line needs a name');
  let rule: ReturnType<typeof shopLaborHours> | undefined;
  let hours: number;
  if (l.bookHours !== undefined) {
    rule = shopLaborHours(Number(l.bookHours));
    hours = rule.billedHours;
  } else {
    hours = Number(l.hours);
    if (!Number.isFinite(hours) || hours < 0) throw new Error(`labor "${String(l.name)}" needs hours or bookHours`);
  }
  const body: Row = { name: String(l.name), hours };
  if (l.technicianId !== undefined) body.technicianId = String(l.technicianId);
  if (l.note !== undefined) body.note = String(l.note);
  copyTaxFlags(l, body);
  const exemptions = applyExemptions(body, o);
  const loc = getDefaultLocationId();
  if (loc) body.locationId = loc;

  const created = await shopmonkeyRequest<Row>('POST', `${servicePath(orderId, serviceId)}/labor`, body);
  const extra: Row = exemptions.length ? { customerExemptionsApplied: exemptions } : {};
  if (rule) extra.laborRule = rule;
  // A customer with their own labor rate or matrix keeps it: the shop rate is not forced on them.
  if (o && (o.laborRateId || o.laborMatrixId) && l.rateDollars !== undefined) {
    return { labor: created, ...extra, rateNotApplied: 'customer has their own labor rate in Shopmonkey, which was kept' };
  }
  const rateCents = toCents(l.rateDollars);
  if (rateCents === undefined) return { labor: created, ...extra };

  // The add-labor body has no rate field; the rate is set with a follow-up update.
  // The add-labor response shape varies; if the new line can't be found in it, read the service back.
  const laborId = findNewLineId(created, 'labors', String(l.name)) ?? (await findLaborOnService(orderId, serviceId, String(l.name)));
  if (!laborId) return { labor: created, ...extra, rateNotApplied: 'could not find the new labor line id to set its rate' };
  const updated = await shopmonkeyRequest<Row>('PUT', `${servicePath(orderId, serviceId)}/labor/${sanitizePathParam(laborId)}`, { rateCents });
  return { labor: updated, rateCents, ...extra };
}

/** Newest labor line with this name on the service, read from the order's service list. */
async function findLaborOnService(orderId: string, serviceId: string, name: string): Promise<string | undefined> {
  try {
    const rows = await shopmonkeyRequest<Row[]>('GET', `/order/${sanitizePathParam(orderId)}/service`);
    const svc = (Array.isArray(rows) ? rows : []).find((r) => String(r.id) === serviceId);
    const labs = (Array.isArray(svc?.labors) ? (svc!.labors as Row[]) : []).filter((x) => x.name === name && typeof x.id === 'string');
    labs.sort((a, b) => String(a.createdDate ?? '').localeCompare(String(b.createdDate ?? '')));
    return labs.length ? String(labs[labs.length - 1].id) : undefined;
  } catch {
    return undefined;
  }
}

async function addPart(orderId: string, serviceId: string, p: Row, o?: Overrides): Promise<Row> {
  if (!p.name) throw new Error('part line needs a name');
  const body: Row = { name: String(p.name), quantity: p.quantity !== undefined ? Number(p.quantity) : 1 };
  for (const k of ['partNumber', 'inventoryPartId', 'note']) if (p[k] !== undefined) body[k] = String(p[k]);
  if (p.priceEstimated === true) body.note = [body.note, 'Price estimated — verify when ordering'].filter(Boolean).join(' · ');
  copyTaxFlags(p, body);
  const exemptions = applyExemptions(body, o);
  const retail = toCents(p.retailPriceDollars);
  const wholesale = toCents(p.wholesaleCostDollars);
  if (retail !== undefined) body.retailCostCents = retail;
  if (wholesale !== undefined) body.wholesaleCostCents = wholesale;
  const loc = getDefaultLocationId();
  if (loc) body.locationId = loc;
  const created = await shopmonkeyRequest<Row>('POST', `${servicePath(orderId, serviceId)}/part`, body);
  return { part: created, ...(exemptions.length ? { customerExemptionsApplied: exemptions } : {}) };
}

/**
 * The add-line endpoints may answer with the line itself, the service, or the
 * whole order (includeOrder defaults to true). Find the id of the line we just added.
 */
function findNewLineId(resp: Row, collection: string, name: string): string | undefined {
  if (!resp || typeof resp !== 'object') return undefined;
  if (typeof resp.id === 'string' && resp.name === name && !(collection in resp) && !('services' in resp)) return resp.id;
  const pools: Row[][] = [];
  if (Array.isArray(resp[collection])) pools.push(resp[collection] as Row[]);
  if (Array.isArray(resp.services)) {
    for (const s of resp.services as Row[]) if (Array.isArray(s[collection])) pools.push(s[collection] as Row[]);
  }
  const matches = pools.flat().filter((x) => x && x.name === name && typeof x.id === 'string');
  if (matches.length === 0) return undefined;
  // Newest wins when names repeat.
  matches.sort((a, b) => String(a.createdDate ?? '').localeCompare(String(b.createdDate ?? '')));
  return String(matches[matches.length - 1].id);
}

async function listServiceIds(orderId: string): Promise<Set<string>> {
  const rows = await shopmonkeyRequest<Row[]>('GET', `/order/${sanitizePathParam(orderId)}/service`);
  return new Set((Array.isArray(rows) ? rows : []).map((r) => String(r.id)));
}

/** Adds one service and returns its id, found by comparing the service list before and after. */
async function addService(orderId: string, svc: Row): Promise<{ serviceId?: string; response: unknown }> {
  const before = await listServiceIds(orderId);
  const item: Row = {};
  if (svc.cannedServiceId) item.fromCannedServiceId = String(svc.cannedServiceId);
  else item.name = String(svc.name);
  if (svc.note !== undefined && !svc.cannedServiceId) item.note = String(svc.note);
  const loc = getDefaultLocationId();
  if (loc) item.locationId = loc;
  const response = await shopmonkeyRequest<unknown>('POST', `/order/${sanitizePathParam(orderId)}/service`, [item] as unknown as Row);
  const after = await listServiceIds(orderId);
  const added = [...after].filter((id) => !before.has(id));
  return { serviceId: added[added.length - 1], response };
}

/** Add services (canned or custom, with their labour and part lines) to an order, one at a time; stops at the first failure. */
async function buildServices(orderId: string, services: Row[], overrides: Overrides): Promise<{ log: Row[]; failed: boolean }> {
  const log: Row[] = [];
  let failed = false;
    for (const [i, s] of services.entries()) {
      const label = s.cannedServiceId ? `canned service ${String(s.cannedServiceId)}` : `"${String(s.name)}"`;
      try {
        const { serviceId } = await addService(orderId, s);
        if (!serviceId) throw new Error('service was sent but its id could not be found afterwards');
        const entry: Row = { service: i + 1, label, serviceId, labor: [], parts: [] };
        if (s.cannedServiceId && s.note !== undefined) {
          // A copied canned service brings its own note; set ours afterwards.
          await shopmonkeyRequest('PUT', servicePath(orderId, serviceId), { note: String(s.note) });
        }
        if (s.recommended === true) {
          // Recommended but visible: the advisor decides whether to hide it.
          await shopmonkeyRequest('PUT', servicePath(orderId, serviceId), { recommended: true, hidden: false });
          entry.recommended = true;
        }
        for (const l of (Array.isArray(s.labor) ? s.labor : []) as Row[]) {
          (entry.labor as unknown[]).push(await addLabor(orderId, serviceId, l, overrides));
        }
        for (const p of (Array.isArray(s.parts) ? s.parts : []) as Row[]) {
          (entry.parts as unknown[]).push(await addPart(orderId, serviceId, p, overrides));
        }
        log.push(entry);
      } catch (e) {
        failed = true;
        log.push({ service: i + 1, label, error: e instanceof Error ? e.message : String(e) });
        break;
      }
    }

  return { log, failed };
}

/** Find an order (estimate, work order or invoice) by its number, e.g. "5458". */
export async function findOrderByNumber(numberIn: string): Promise<Row | undefined> {
  const n = numberIn.replace(/[^0-9A-Za-z-]/g, '');
  if (!n) return undefined;
  const match = (rows: unknown) => (Array.isArray(rows) ? (rows as Row[]) : []).find((o) => String(o.number) === n);
  const known = orderIdForNumber(n);
  if (known) {
    try { const o = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(known)}`); if (String(o.number) === n) return o; } catch { /* look it up */ }
  }
  // Shopmonkey honours a `where` filter on GET /order (the number is stored as text, sometimes as a number).
  for (const num of [n, Number(n)]) {
    if (typeof num === 'number' && !Number.isFinite(num)) continue;
    try { const hit = match(await shopmonkeyRequest<Row[]>('GET', '/order', undefined, { where: JSON.stringify({ number: num }), limit: '5' })); if (hit) return hit; } catch { /* try the next way */ }
  }
  try { const hit = match(await shopmonkeyRequest<Row[]>('POST', '/order/search', { where: { number: n }, limit: 5 } as Row)); if (hit) return hit; } catch { /* not supported */ }
  try { const hit = match(await shopmonkeyRequest<Row[]>('GET', '/order', undefined, { number: n, limit: '5' })); if (hit) return hit; } catch { /* not supported */ }
  // Estimates the estimator saved itself are in the library.
  try {
    const hit = (await loadLibrary()).find((e) => String(e.orderNumber) === n);
    if (hit) { const o = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(hit.orderId)}`); if (String(o.number) === n) return o; }
  } catch { /* keep looking */ }
  // Last resort: read the order list. Shopmonkey's paging isn't stable, so go through it twice.
  for (let pass = 0; pass < 2; pass++) {
    for (let skip = 0; skip < 3000; skip += 100) {
      let page: Row[] = [];
      try { page = await shopmonkeyRequest<Row[]>('GET', '/order', undefined, { limit: '100', skip: String(skip) }); } catch { break; }
      const hit = match(page);
      if (hit) return hit;
      if (!Array.isArray(page) || page.length < 100) break;
    }
  }
  return undefined;
}

/** Why an order can't be changed, or undefined if it can. Paid or locked invoices are never changed. */
export function editBlock(o: Row): string | undefined {
  if (o.deleted === true) return 'This order was deleted.';
  if (o.status === 'Invoice') {
    if (o.paid === true || Number(o.paidCostCents ?? 0) > 0) return `Invoice #${String(o.number)} has payments on it, so it can't be changed here. Change it in Shopmonkey.`;
    if (String(o.invoiceLockState ?? '') !== 'Unlocked') return `Invoice #${String(o.number)} is locked. Unlock it in Shopmonkey first.`;
  }
  return undefined;
}

function orderSummary(o: Row, services: Row[]): Row {
  return {
    orderId: o.id, number: o.number, status: o.status, name: o.name ?? o.generatedName, customerId: o.customerId, vehicleId: o.vehicleId,
    customer: o.generatedCustomerName, vehicle: o.generatedVehicleName,
    totalDollars: typeof o.totalCostCents === 'number' ? o.totalCostCents / 100 : undefined,
    paid: o.paid === true, invoiceLockState: o.invoiceLockState, canEdit: !editBlock(o), cannotEditReason: editBlock(o),
    services: services.map((sv) => ({
      serviceId: sv.id, name: sv.name, recommended: sv.recommended === true,
      labor: (Array.isArray(sv.labors) ? (sv.labors as Row[]) : []).map((l) => ({ id: l.id, name: l.name, hours: l.hours, rateDollars: typeof l.rateCents === 'number' ? l.rateCents / 100 : undefined })),
      parts: (Array.isArray(sv.parts) ? (sv.parts as Row[]) : []).map((p) => ({ id: p.id, name: p.name, partNumber: p.partNumber, quantity: p.quantity, retailDollars: typeof p.retailCostCents === 'number' ? p.retailCostCents / 100 : undefined })),
      tires: (Array.isArray(sv.tires) ? (sv.tires as Row[]) : []).map((t) => ({ id: t.id, name: t.name, quantity: t.quantity })),
      subtotalDollars: (Number(sv.calculatedLaborCents ?? 0) + Number(sv.calculatedPartsCents ?? 0) + Number(sv.calculatedTiresCents ?? 0) + Number(sv.calculatedFeeCents ?? 0)) / 100,
    })),
  };
}

export const handlers: ToolHandlerMap = {
  async delete_from_order(args) {
    const type = String(args.itemType ?? '');
    if (!args.orderId || !args.serviceId || !['service', 'labor', 'part', 'tire', 'fee'].includes(type)) return err('orderId, serviceId and itemType (service, labor, part, tire or fee) are required');
    if (type !== 'service' && !args.itemId) return err('itemId is required to remove a single line');
    const orderId = String(args.orderId), serviceId = String(args.serviceId);
    const order = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(orderId)}`);
    const block = editBlock(order);
    if (block) return ok({ removed: false, reason: block }, true);
    const sv = await shopmonkeyRequest<Row[]>('GET', `/order/${sanitizePathParam(orderId)}/service`);
    const svc = (Array.isArray(sv) ? sv : []).find((x) => String(x.id) === serviceId);
    if (!svc) return ok({ removed: false, reason: 'That service is not on this order (it may already be gone).' }, true);
    let what = `service "${String(svc.name)}"`;
    if (type !== 'service') {
      const key = type === 'labor' ? 'labors' : `${type}s`;
      const line = (Array.isArray(svc[key]) ? (svc[key] as Row[]) : []).find((x) => String(x.id) === String(args.itemId));
      if (!line) return ok({ removed: false, reason: `That ${type} line is not on "${String(svc.name)}" (it may already be gone).` }, true);
      what = `${type} line "${String(line.name ?? '')}" from "${String(svc.name)}"`;
    }
    const target = type === 'service' ? servicePath(orderId, serviceId) : `${servicePath(orderId, serviceId)}/${type}/${sanitizePathParam(String(args.itemId))}`;
    await shopmonkeyRequest<void>('DELETE', target);
    let after: Row = order;
    try { after = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(orderId)}`); } catch { /* keep */ }
    const rebased = await rebaseline(orderId).catch(() => false);
    return ok({ removed: true, what, number: after.number, totalDollars: typeof after.totalCostCents === 'number' ? after.totalCostCents / 100 : undefined, libraryUpdated: rebased });
  },

  async find_order_by_number(args) {
    if (args.number === undefined || String(args.number).trim() === '') return err('number is required');
    const o = await findOrderByNumber(String(args.number));
    if (!o) return ok({ found: false, note: `No order #${String(args.number)} found. Check the number.` });
    const sv = await shopmonkeyRequest<Row[]>('GET', `/order/${sanitizePathParam(String(o.id))}/service`);
    return ok({ found: true, ...orderSummary(o, Array.isArray(sv) ? sv : []) });
  },

  async add_services_to_order(args) {
    if (!args.orderId) return err('orderId is required');
    const services = Array.isArray(args.services) ? (args.services as Row[]) : [];
    if (services.length === 0) return err('services must list at least one service');
    for (const [i, x] of services.entries()) if (!x.cannedServiceId && !x.name) return err(`service #${i + 1} needs a cannedServiceId or a name`);
    const orderId = String(args.orderId);
    const order = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(orderId)}`);
    const block = editBlock(order);
    if (block) return ok({ added: false, reason: block }, true);
    const overrides = await customerOverrides(String(order.customerId));
    const { log, failed } = await buildServices(orderId, services, overrides);
    let after: Row = order;
    try { after = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(orderId)}`); } catch { /* keep */ }
    const rebased = await rebaseline(orderId).catch(() => false);
    return ok({
      added: !failed, complete: !failed, orderId, number: after.number, status: after.status,
      totalDollars: typeof after.totalCostCents === 'number' ? after.totalCostCents / 100 : undefined,
      customerOverrides: overrideSummary(overrides), steps: log, libraryUpdated: rebased,
    });
  },

  async add_labor_to_service(args) {
    if (!args.orderId || !args.serviceId) return err('orderId and serviceId are required');
    const o = await overridesForOrder(String(args.orderId));
    const result = await addLabor(String(args.orderId), String(args.serviceId), args, o);
    return ok({ added: true, customerOverrides: o ? overrideSummary(o) : undefined, ...result });
  },

  async add_part_to_service(args) {
    if (!args.orderId || !args.serviceId) return err('orderId and serviceId are required');
    const o = await overridesForOrder(String(args.orderId));
    const result = await addPart(String(args.orderId), String(args.serviceId), args, o);
    return ok({ added: true, customerOverrides: o ? overrideSummary(o) : undefined, ...result });
  },

  async create_estimate(args) {
    if (!args.customerId || !args.vehicleId) return err('customerId and vehicleId are required');
    const services = Array.isArray(args.services) ? (args.services as Row[]) : [];
    if (services.length === 0) return err('services must list at least one service');
    for (const [i, s] of services.entries()) {
      if (!s.cannedServiceId && !s.name) return err(`service #${i + 1} needs a cannedServiceId or a name`);
    }

    const overrides = await customerOverrides(String(args.customerId));

    const orderBody: Row = { customerId: String(args.customerId), vehicleId: String(args.vehicleId) };
    for (const k of ['name', 'complaint', 'recommendation']) if (args[k] !== undefined) orderBody[k] = String(args[k]);
    const loc = args.locationId !== undefined ? String(args.locationId) : getDefaultLocationId();
    if (loc) orderBody.locationId = loc;

    const order = await shopmonkeyRequest<Row>('POST', '/order', orderBody);
    const orderId = String(order.id ?? '');
    if (!orderId) return ok({ created: false, error: 'Shopmonkey did not return an order id', response: order }, true);

    const { log, failed } = await buildServices(orderId, services, overrides);

    // Read the finished order back so totals reflect everything Shopmonkey applied.
    let finalOrder: unknown = order;
    try {
      finalOrder = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(orderId)}`);
    } catch { /* keep the create response */ }

    // Customer discount: make sure the estimate carries it; if not, set it and verify.
    let discount: Row | undefined;
    if (overrides.discountPercent > 0) {
      const has = (x: Row) => Number(x.discountPercent ?? x.appliedDiscountPercent ?? 0) === overrides.discountPercent;
      if (has(finalOrder as Row)) {
        discount = { customerDiscountPercent: overrides.discountPercent, applied: true, how: 'already on the estimate' };
      } else {
        try {
          await shopmonkeyRequest('PUT', `/order/${sanitizePathParam(orderId)}`, { discountPercent: overrides.discountPercent });
          finalOrder = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(orderId)}`);
          discount = { customerDiscountPercent: overrides.discountPercent, applied: has(finalOrder as Row), how: 'set after building' };
        } catch (e) {
          discount = { customerDiscountPercent: overrides.discountPercent, applied: false, error: e instanceof Error ? e.message : String(e) };
        }
      }
    }

    // Every estimate goes into the library so the shop can rate it.
    let library: Row;
    try {
      const e = await logEstimate(orderId, {
        request: typeof args.request === 'string' ? args.request : undefined,
        summary: typeof args.summary === 'string' ? args.summary : undefined,
        sources: Array.isArray(args.sources) ? args.sources.map(String) : undefined,
      });
      library = { logged: true, orderNumber: e.orderNumber };
    } catch (e) {
      library = { logged: false, error: e instanceof Error ? e.message : String(e) };
    }

    const discountProblem = discount !== undefined && discount.applied !== true;
    const exempt = overrides.gstExempt || overrides.pstExempt || overrides.hstExempt;
    const usedCanned = services.some((x) => x.cannedServiceId);
    const f = finalOrder as Row;
    return ok({
      created: true,
      complete: !failed && !discountProblem,
      orderId,
      number: f.number ?? order.number,
      status: f.status ?? order.status,
      totalDollars: typeof f.totalCostCents === 'number' ? f.totalCostCents / 100 : undefined,
      customerOverrides: overrideSummary(overrides),
      discount,
      library,
      steps: log,
      warning: discountProblem
        ? `Customer has a ${overrides.discountPercent}% discount that could not be confirmed on this estimate — apply it in Shopmonkey before sending.`
        : undefined,
      taxCheck: exempt && usedCanned
        ? 'Customer is tax-exempt and canned services were copied with their own tax settings. Check those lines in Shopmonkey show the exemption.'
        : undefined,
      note: failed ? 'Stopped at the failed step. Earlier services were kept on the estimate; fix the problem and add the rest with add_service_to_order.' : undefined,
      order: finalOrder,
    }, failed || discountProblem);
  },

  async calculate_labor_hours(args) {
    if (args.bookHours === undefined) return err('bookHours is required');
    try {
      return ok(shopLaborHours(Number(args.bookHours)));
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
  },

  async update_part_on_service(args) {
    if (!args.orderId || !args.serviceId || !args.partId) return err('orderId, serviceId and partId are required');
    const body: Row = {};
    if (args.name !== undefined) body.name = String(args.name);
    if (args.quantity !== undefined) {
      const q = Number(args.quantity);
      if (!Number.isFinite(q) || q <= 0) return err('quantity must be a positive number');
      body.quantity = q;
    }
    if (args.partNumber !== undefined) body.partNumber = String(args.partNumber);
    if (args.note !== undefined) body.note = String(args.note);
    const retail = toCents(args.retailPriceDollars);
    const wholesale = toCents(args.wholesaleCostDollars);
    if (retail !== undefined) body.retailCostCents = retail;
    if (wholesale !== undefined) body.wholesaleCostCents = wholesale;
    if (Object.keys(body).length === 0) return err('nothing to change');
    const data = await shopmonkeyRequest<Row>('PUT', `${servicePath(String(args.orderId), String(args.serviceId))}/part/${sanitizePathParam(String(args.partId))}`, body);
    return ok({ updated: true, sent: body, result: data });
  },

  async update_labor_on_service(args) {
    if (!args.orderId || !args.serviceId || !args.laborId) return err('orderId, serviceId and laborId are required');
    const body: Row = {};
    let rule: ReturnType<typeof shopLaborHours> | undefined;
    if (args.name !== undefined) body.name = String(args.name);
    if (args.bookHours !== undefined) {
      try { rule = shopLaborHours(Number(args.bookHours)); } catch (e) { return err(e instanceof Error ? e.message : String(e)); }
      body.hours = rule.billedHours;
    } else if (args.hours !== undefined) {
      const h = Number(args.hours);
      if (!Number.isFinite(h) || h < 0) return err('hours must be a number');
      body.hours = h;
    }
    const rate = toCents(args.rateDollars);
    if (rate !== undefined) body.rateCents = rate;
    if (args.note !== undefined) body.note = String(args.note);
    if (Object.keys(body).length === 0) return err('nothing to change');
    const data = await shopmonkeyRequest<Row>('PUT', `${servicePath(String(args.orderId), String(args.serviceId))}/labor/${sanitizePathParam(String(args.laborId))}`, body);
    return ok({ updated: true, sent: body, laborRule: rule, result: data });
  },
};
