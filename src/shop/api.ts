// TJ Shop: a Shopmonkey v3 compatible API. Same paths, same field names, same reply shape
// ({ success, data, meta }), so the estimator and tech tool can switch to it by changing
// SHOPMONKEY_BASE_URL. Only the parts our tools use, plus what the office screens need.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { matches, sortRows, type Row, type Kind } from './db.js';
import { Shop, ShopError, LINE_KINDS, type LineKind } from './core.js';

export interface Req { method: string; path: string; query: URLSearchParams; body: unknown; user?: string }
export interface Reply { status: number; data?: unknown; meta?: Row; message?: string; code?: string }

type Handler = (shop: Shop, m: string[], r: Req) => Reply | Promise<Reply>;
const routes: { method: string; re: RegExp; fn: Handler }[] = [];
const on = (method: string, path: string, fn: Handler) => {
  routes.push({ method, re: new RegExp('^' + path.replace(/:\w+/g, '([^/]+)') + '/?$'), fn });
};

const str = (v: unknown) => (v == null ? '' : String(v));
const obj = (b: unknown): Row => (b && typeof b === 'object' && !Array.isArray(b) ? b as Row : {});
const ok = (data: unknown, meta?: Row): Reply => ({ status: 200, data, meta });
const notFound = (what: string): never => { throw new ShopError(404, `${what} not found`, 'not_found'); };

/** Paging and filters shared by list (GET ?where=&limit=&skip=) and search (POST {where,limit,skip,orderBy}). */
const PAGING = new Set(['limit', 'skip', 'where', 'orderBy', 'sort', 'order', 'include', 'locationIds', 'q']);

/** Plain search: every word must appear somewhere in the record (names, phones, plates, VINs, numbers). */
function textMatch(r: Row, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = JSON.stringify(r).toLowerCase(), digits = hay.replace(/[^0-9a-z]/g, '');
  return words.every((w) => hay.includes(w) || (w.replace(/[^0-9a-z]/g, '').length >= 3 && digits.includes(w.replace(/[^0-9a-z]/g, ''))));
}
function page(rows: Row[], r: Req, extra: Row = {}): Reply {
  const body = obj(r.body);
  let where: unknown = body.where ?? extra.where;
  const qWhere = r.query.get('where');
  if (qWhere) { try { where = { ...obj(where), ...obj(JSON.parse(qWhere)) }; } catch { throw new ShopError(400, 'where is not valid JSON', 'bad_request'); } }
  const simple: Row = {};
  if (r.method === 'GET') for (const [k, v] of r.query) if (!PAGING.has(k)) simple[k] = v === 'true' ? true : v === 'false' ? false : v;
  const q = str(body.q ?? r.query.get('q'));
  let out = rows.filter((x) => matches(x, where) && matches(x, simple) && (!q || textMatch(x, q)));
  out = sortRows(out, body.orderBy ?? r.query.get('orderBy') ?? r.query.get('sort') ?? extra.orderBy);
  const limit = Math.min(1000, Math.max(1, Number(body.limit ?? r.query.get('limit') ?? 100) || 100));
  const skip = Math.max(0, Number(body.skip ?? r.query.get('skip') ?? 0) || 0);
  const data = out.slice(skip, skip + limit);
  return ok(data, { total: out.length, hasMore: skip + data.length < out.length });
}

const alive = (r: Row) => r.deleted !== true;
const one = (shop: Shop, kind: Kind, id: string, what: string) => { const r = shop.store.get(kind, id); return r && alive(r) ? r : notFound(what); };
const simpleUpdate = (shop: Shop, kind: Kind, id: string, body: unknown, what: string) => {
  one(shop, kind, id, what);
  const change = { ...obj(body) }; delete change.id; delete change.createdDate;
  return ok(shop.store.update(kind, id, change));
};

/* ---------------- Customers ---------------- */
on('GET', '/customer', (s, _m, r) => page(s.store.list('customer', alive), r));
on('POST', '/customer/search', (s, _m, r) => page(s.store.list('customer', alive), r));
on('POST', '/customer', (s, _m, r) => ok(s.createCustomer(obj(r.body), r.user)));
on('GET', '/customer/:id', (s, m) => ok(one(s, 'customer', m[0], 'Customer')));
on('PUT', '/customer/:id', (s, m, r) => simpleUpdate(s, 'customer', m[0], r.body, 'Customer'));
on('GET', '/customer/:id/vehicle', (s, m, r) => { one(s, 'customer', m[0], 'Customer'); return page(s.vehiclesFor(m[0]), r); });
on('GET', '/customer/:id/order', (s, m, r) => page(s.store.list('order', (o) => alive(o) && o.customerId === m[0]), r));
on('GET', '/customer/:id/deferred_service', (s, m, r) => {
  const orders = new Set(s.store.list('order', (o) => alive(o) && o.customerId === m[0]).map((o) => str(o.id)));
  return page(s.store.list('service', (x) => alive(x) && orders.has(str(x.orderId)) && x.authorizationStatus === 'Declined'), r);
});
on('POST', '/customer/email/search', (s, _m, r) => {
  const b = obj(r.body); const list = Array.isArray(b.emails) ? b.emails : [b.email];
  const emails = list.map((e) => (typeof e === 'object' && e ? str((e as Row).email) : str(e))).filter(Boolean);
  const seen = new Map<string, Row>(); for (const e of emails) for (const c of s.findCustomersByEmail(e)) seen.set(str(c.id), c);
  return ok([...seen.values()]);
});
on('POST', '/customer/phone_number/search', (s, _m, r) => {
  const b = obj(r.body); const list = Array.isArray(b.phoneNumbers) ? b.phoneNumbers : [b.phoneNumber ?? b.number];
  const nums = list.map((p) => (typeof p === 'object' && p ? str((p as Row).number) : str(p))).filter(Boolean);
  const seen = new Map<string, Row>(); for (const p of nums) for (const c of s.findCustomersByPhone(p)) seen.set(str(c.id), c);
  return ok([...seen.values()]);
});

/* ---------------- Vehicles ---------------- */
on('GET', '/vehicle', (s, _m, r) => page(s.store.list('vehicle', alive), r));
on('POST', '/vehicle/search', (s, _m, r) => page(s.store.list('vehicle', alive), r));
on('POST', '/vehicle', (s, _m, r) => ok(s.createVehicle(obj(r.body), r.user)));
on('GET', '/vehicle/vin/:vin', (s, m) => {
  const vin = decodeURIComponent(m[0]).toUpperCase();
  return ok(s.store.list('vehicle', (v) => alive(v) && v.vin === vin)[0] ?? notFound('Vehicle'));
});
on('GET', '/vehicle/license_plate/:region/:plate', (s, m) => {
  const region = decodeURIComponent(m[0]).toUpperCase(), plate = decodeURIComponent(m[1]).toUpperCase().replace(/\s+/g, '');
  const hit = s.store.list('vehicle', (v) => alive(v) && v.licensePlate === plate && (!v.licensePlateState || str(v.licensePlateState).toUpperCase() === region));
  return ok(hit[0] ?? notFound('Vehicle'));
});
on('GET', '/vehicle/:id', (s, m) => ok(one(s, 'vehicle', m[0], 'Vehicle')));
on('PUT', '/vehicle/:id', (s, m, r) => {
  const b = { ...obj(r.body) }; delete b.customerIds;
  if (b.vin) b.vin = str(b.vin).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (b.vin && s.store.list('vehicle', (v) => alive(v) && v.vin === b.vin && v.id !== m[0]).length) throw new ShopError(409, `Another vehicle already has VIN ${str(b.vin)}`, 'duplicate');
  return simpleUpdate(s, 'vehicle', m[0], b, 'Vehicle');
});
on('PUT', '/vehicle/:id/owner', (s, m, r) => ok(s.setOwner(m[0], str(obj(r.body).customerId))));
on('GET', '/vehicle/:id/owners', (s, m) => ok(((one(s, 'vehicle', m[0], 'Vehicle').customerIds as string[]) ?? []).map((id) => s.store.get('customer', id)).filter(Boolean).map((c) => ({ ...c, customerId: c!.id }))));
on('GET', '/vehicle/:id/order', (s, m, r) => page(s.store.list('order', (o) => alive(o) && o.vehicleId === m[0]), r));

/* ---------------- Orders, jobs and lines ---------------- */
on('GET', '/order', (s, _m, r) => page(s.store.list('order', alive), r));
on('POST', '/order/search', (s, _m, r) => page(s.store.list('order', alive), r));
on('POST', '/order', (s, _m, r) => ok(s.createOrder(obj(r.body), r.user)));
on('GET', '/order/:id', (s, m) => ok(one(s, 'order', m[0], 'Order')));
on('PUT', '/order/:id', (s, m, r) => ok(s.updateOrder(m[0], obj(r.body), r.user)));
on('DELETE', '/order/:id', (s, m, r) => ok(s.deleteOrder(m[0], r.user)));
on('GET', '/order/:id/service', (s, m) => { one(s, 'order', m[0], 'Order'); return ok(s.services(m[0])); });
on('POST', '/order/:id/service', (s, m, r) => {
  // Shopmonkey takes an array of jobs here; one object works too.
  const items = Array.isArray(r.body) ? r.body as Row[] : [obj(r.body)];
  const made = items.map((b) => s.addService(m[0], obj(b), r.user));
  return ok(Array.isArray(r.body) ? made : made[0]);
});
on('GET', '/order/:id/service/:sid', (s, m) => ok(s.service(m[0], m[1])));
on('PUT', '/order/:id/service/:sid', (s, m, r) => ok(s.updateService(m[0], m[1], obj(r.body), r.user)));
on('DELETE', '/order/:id/service/:sid', (s, m, r) => { s.removeService(m[0], m[1], r.user); return ok({ id: m[1] }); });
for (const k of LINE_KINDS) {
  on('POST', `/order/:id/service/:sid/${k}`, (s, m, r) => ok(s.addLine(k as LineKind, m[0], m[1], obj(r.body), r.user)));
  on('PUT', `/order/:id/service/:sid/${k}/:lid`, (s, m, r) => ok(s.updateLine(k as LineKind, m[0], m[1], m[2], obj(r.body), r.user)));
  on('DELETE', `/order/:id/service/:sid/${k}/:lid`, (s, m, r) => { s.removeLine(k as LineKind, m[0], m[1], m[2], r.user); return ok({ id: m[2] }); });
}
on('GET', '/order/:id/payment', (s, m, r) => page(s.store.list('payment', (p) => p.orderId === m[0]), r));
on('GET', '/order/:id/inspection', (s, m, r) => page(s.store.list('inspection', (i) => alive(i) && i.orderId === m[0]).map((i) => s.inspection(str(i.id))), r));

/* ---------------- Labour (all lines, for reports and the goal board) ---------------- */
on('GET', '/labor', (s, _m, r) => page(s.store.list('labor'), r));
on('POST', '/labor/search', (s, _m, r) => page(s.store.list('labor'), r));

/* ---------------- Canned services ---------------- */
on('GET', '/canned_service', (s, _m, r) => page(s.store.list('canned_service', alive).map((c) => s.cannedService(str(c.id))), r));
on('POST', '/canned_service/search', (s, _m, r) => page(s.store.list('canned_service', alive).map((c) => s.cannedService(str(c.id))), r));
on('POST', '/canned_service', (s, _m, r) => ok(s.createCanned(obj(r.body))));
on('GET', '/canned_service/:id', (s, m) => ok(s.cannedService(m[0])));
on('PUT', '/canned_service/:id', (s, m, r) => { simpleUpdate(s, 'canned_service', m[0], r.body, 'Canned service'); return ok(s.cannedService(m[0])); });
on('DELETE', '/canned_service/:id', (s, m) => { one(s, 'canned_service', m[0], 'Canned service'); s.store.update('canned_service', m[0], { deleted: true }); return ok({ id: m[0] }); });
for (const k of LINE_KINDS) {
  on('POST', `/canned_service/:id/${k}`, (s, m, r) => ok(s.addCannedLine(k as LineKind, m[0], obj(r.body))));
  on('PUT', `/canned_service/:id/${k}/:lid`, (s, m, r) => ok(s.updateCannedLine(k as LineKind, m[0], m[1], obj(r.body))));
  on('DELETE', `/canned_service/:id/${k}/:lid`, (s, m) => { s.removeCannedLine(k as LineKind, m[0], m[1]); return ok({ id: m[1] }); });
}

/* ---------------- Appointments ---------------- */
const APPT_STATUS = ['Pending', 'Confirmed', 'Declined', 'Cancelled', 'NoShow', 'Arrived'];
function apptBody(b: Row): Row {
  const out = { ...b }; delete out.id;
  if (out.confirmationStatus && !APPT_STATUS.includes(str(out.confirmationStatus))) throw new ShopError(400, `confirmationStatus must be one of ${APPT_STATUS.join(', ')}`, 'bad_request');
  if (out.startDate && out.endDate && Date.parse(str(out.endDate)) < Date.parse(str(out.startDate))) throw new ShopError(400, 'endDate is before startDate', 'bad_request');
  return out;
}
/** Appointments come with their order, customer and vehicle, as Shopmonkey sends them. */
const withLinks = (s: Shop, a: Row): Row => ({
  ...a,
  order: a.orderId ? s.store.get('order', str(a.orderId)) ?? null : null,
  customer: a.customerId ? s.store.get('customer', str(a.customerId)) ?? null : null,
  vehicle: a.vehicleId ? s.store.get('vehicle', str(a.vehicleId)) ?? null : null,
});
on('GET', '/appointment', (s, _m, r) => { const p = page(s.store.list('appointment', alive), r); return { ...p, data: (p.data as Row[]).map((a) => withLinks(s, a)) }; });
on('POST', '/appointment/search', (s, _m, r) => { const p = page(s.store.list('appointment', alive), r); return { ...p, data: (p.data as Row[]).map((a) => withLinks(s, a)) }; });
on('POST', '/appointment', (s, _m, r) => {
  const b = apptBody(obj(r.body));
  if (!b.startDate) throw new ShopError(400, 'startDate is required', 'bad_request');
  if (!b.endDate) b.endDate = new Date(Date.parse(str(b.startDate)) + 3600_000).toISOString();
  return ok(s.store.insert('appointment', { name: 'Appointment', confirmationStatus: 'Pending', deleted: false, ...b }));
});
on('GET', '/appointment/:id', (s, m) => ok(withLinks(s, one(s, 'appointment', m[0], 'Appointment'))));
on('PUT', '/appointment/:id', (s, m, r) => simpleUpdate(s, 'appointment', m[0], apptBody(obj(r.body)), 'Appointment'));
on('DELETE', '/appointment/:id', (s, m) => { one(s, 'appointment', m[0], 'Appointment'); return ok(s.store.update('appointment', m[0], { deleted: true, confirmationStatus: 'Cancelled' })); });

/* ---------------- Inspections ---------------- */
on('GET', '/inspection', (s, _m, r) => page(s.store.list('inspection', alive).map((i) => s.inspection(str(i.id))), r));
on('POST', '/inspection', (s, _m, r) => ok(s.createInspection(obj(r.body), r.user)));
on('GET', '/inspection/:id', (s, m) => ok(s.inspection(m[0])));
on('PUT', '/inspection/:id', (s, m, r) => { simpleUpdate(s, 'inspection', m[0], r.body, 'Inspection'); return ok(s.inspection(m[0])); });
on('POST', '/inspection/:id/item', (s, m, r) => ok(s.addInspectionItem(m[0], obj(r.body))));
on('PUT', '/inspection/:id/item/:iid', (s, m, r) => ok(s.updateInspectionItem(m[0], m[1], obj(r.body))));
on('GET', '/inspection_template', (s, _m, r) => page(s.store.list('inspection_template', alive), r));
on('POST', '/inspection_template', (s, _m, r) => ok(s.store.insert('inspection_template', { items: [], deleted: false, ...obj(r.body) })));

/* ---------------- Inventory ---------------- */
for (const kind of ['inventory_part', 'inventory_tire'] as const) {
  on('GET', `/${kind}`, (s, _m, r) => page(s.store.list(kind, alive), r));
  on('POST', `/${kind}/search`, (s, _m, r) => {
    const q = str(obj(r.body).query ?? obj(r.body).search).toLowerCase();
    const rows = s.store.list(kind, (p) => alive(p) && (!q || [p.name, p.partNumber, p.brand, p.model, p.size].some((x) => str(x).toLowerCase().includes(q))));
    return page(rows, r);
  });
  on('POST', `/${kind}`, (s, _m, r) => ok(s.store.insert(kind, { quantity: 0, deleted: false, ...obj(r.body) })));
  on('GET', `/${kind}/:id`, (s, m) => ok(one(s, kind, m[0], 'Inventory item')));
  on('PUT', `/${kind}/:id`, (s, m, r) => simpleUpdate(s, kind, m[0], r.body, 'Inventory item'));
  on('PATCH', `/${kind}/:id/delete`, (s, m) => { one(s, kind, m[0], 'Inventory item'); return ok(s.store.update(kind, m[0], { deleted: true })); });
}

/* ---------------- Payments ---------------- */
on('GET', '/payment', (s, _m, r) => page(s.store.list('payment'), r));
on('POST', '/payment', (s, _m, r) => ok(s.addPayment(obj(r.body), r.user)));
on('GET', '/payment/:id', (s, m) => ok(one(s, 'payment', m[0], 'Payment')));
on('POST', '/integration/payment/search', (s, _m, r) => page(s.store.list('payment'), r));

/* ---------------- Users and time clock ---------------- */
const safeUser = (u: Row) => { const o = { ...u }; delete o.passwordHash; return o; };
on('GET', '/user', (s, _m, r) => page(s.store.list('user', alive).map(safeUser), r));
on('POST', '/user', (s, _m, r) => { const b = { ...obj(r.body) }; delete b.passwordHash; return ok(safeUser(s.store.insert('user', { active: true, technician: false, deleted: false, ...b }))); });
on('GET', '/user/:id', (s, m) => ok(safeUser(one(s, 'user', m[0], 'User'))));
on('PUT', '/user/:id', (s, m, r) => { const b = { ...obj(r.body) }; delete b.passwordHash; one(s, 'user', m[0], 'User'); return ok(safeUser(s.store.update('user', m[0], b)!)); });
on('POST', '/timesheet/clock_in', (s, _m, r) => ok(s.clockIn(obj(r.body))));
on('PUT', '/timesheet/:id/clock_out', (s, m) => ok(s.clockOut(m[0])));
on('POST', '/timesheet/search', (s, _m, r) => page(s.store.list('timesheet'), r));
on('GET', '/timesheet', (s, _m, r) => page(s.store.list('timesheet'), r));

/* ---------------- Labels, locations, board columns, webhooks ---------------- */
on('GET', '/label', (s, _m, r) => page(s.store.list('label', alive), r));
on('POST', '/label', (s, _m, r) => ok(s.store.insert('label', { color: '#888888', deleted: false, ...obj(r.body) })));
on('GET', '/label/:id', (s, m) => ok(one(s, 'label', m[0], 'Label')));
on('PUT', '/label/:id/assign', (s, m, r) => { const b = obj(r.body); return ok(s.assignLabel(m[0], str(b.entity), str(b.entityId))); });
on('GET', '/location', (s, _m, r) => page(s.store.list('location', alive), r));
on('GET', '/workflow_status', (s, _m, r) => page(s.store.list('workflow_status', alive), r, { orderBy: 'ordinal' }));
on('POST', '/workflow_status', (s, _m, r) => ok(s.store.insert('workflow_status', { ordinal: s.store.list('workflow_status').length, deleted: false, ...obj(r.body) })));
on('GET', '/webhook', (s, _m, r) => page(s.store.list('webhook', alive), r));
on('POST', '/webhook', (s, _m, r) => {
  const b = obj(r.body); if (!/^https:\/\//.test(str(b.url))) throw new ShopError(400, 'url must start with https://', 'bad_request');
  return ok(s.store.insert('webhook', { enabled: true, triggers: ['order'], deleted: false, ...b }));
});
on('GET', '/webhook/:id', (s, m) => ok(one(s, 'webhook', m[0], 'Webhook')));
on('PUT', '/webhook/:id', (s, m, r) => simpleUpdate(s, 'webhook', m[0], r.body, 'Webhook'));
on('DELETE', '/webhook/:id', (s, m) => { one(s, 'webhook', m[0], 'Webhook'); return ok(s.store.update('webhook', m[0], { deleted: true })); });

/* ---------------- Shop settings (office screens) ---------------- */
on('GET', '/shop/settings', (s) => ok(s.settings));
on('PUT', '/shop/settings', (s, _m, r) => {
  const b = obj(r.body), change: Row = {};
  for (const [k, v] of Object.entries(b)) if (k in s.settings && typeof v === typeof (s.settings as unknown as Row)[k]) change[k] = v;
  return ok(s.saveSettings(change));
});
on('GET', '/shop/audit', (s, _m, r) => page(s.store.list('audit'), r));

/* ---------------- Running a request ---------------- */

/** Order changes go out to webhooks (best effort, never retried, never blocks the reply). */
function notify(shop: Shop, r: Req, reply: Reply): void {
  if (r.method === 'GET' || reply.status !== 200 || !/^\/(order|payment|appointment|customer|vehicle|inspection)\b/.test(r.path)) return;
  const table = r.path.split('/')[1];
  const hooks = shop.store.list('webhook', (w) => alive(w) && w.enabled === true && Array.isArray(w.triggers) && (w.triggers as string[]).includes(table));
  for (const h of hooks) {
    fetch(str(h.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ table, operation: r.method === 'POST' ? 'INSERT' : r.method === 'DELETE' ? 'DELETE' : 'UPDATE', data: reply.data, at: new Date().toISOString() }), signal: AbortSignal.timeout(5000) }).catch(() => undefined);
  }
}

export async function run(shop: Shop, r: Req): Promise<Reply> {
  const path = r.path.replace(/^\/v3/, '').replace(/\/+$/, '') || '/';
  let methodSeen = false;
  for (const rt of routes) {
    const m = path.match(rt.re);
    if (!m) continue;
    methodSeen = true;
    if (rt.method !== r.method) continue;
    try {
      const reply = await rt.fn(shop, m.slice(1).map(decodeURIComponent), { ...r, path });
      notify(shop, { ...r, path }, reply);
      return reply;
    } catch (e) {
      if (e instanceof ShopError) return { status: e.status, message: e.message, code: e.code };
      return { status: 500, message: e instanceof Error ? e.message : String(e), code: 'server_error' };
    }
  }
  return methodSeen ? { status: 405, message: `${r.method} is not allowed on ${path}`, code: 'method_not_allowed' } : { status: 404, message: `No route ${r.method} ${path}`, code: 'not_found' };
}

/** The reply as Shopmonkey sends it. */
export function envelope(rep: Reply): Row {
  return rep.status === 200 ? { success: true, data: rep.data, ...(rep.meta ? { meta: rep.meta } : {}) } : { success: false, message: rep.message, code: rep.code };
}

export async function readBody(req: IncomingMessage, max = 2_000_000): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > max) throw new ShopError(413, 'Request too large', 'too_large'); chunks.push(c as Buffer); }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return undefined;
  try { return JSON.parse(text); } catch { throw new ShopError(400, 'Body is not valid JSON', 'bad_request'); }
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}
