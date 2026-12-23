// Shopmonkey reads and inspection writes for the tech tool. Only what a technician needs leaves the
// server: first name, never a phone number, email or last name.
import { shopmonkeyRequest, sanitizePathParam as sp, getDefaultLocationId } from '../client.js';
import { editBlock, findOrderByNumber } from '../tools/estimates.js';
import { load, save } from './store.js';
import type { TechUser } from './auth.js';

export type Row = Record<string, unknown>;
export const STATUSES = ['Green', 'Yellow', 'Red', 'NotApplicable'] as const;
export const fail = (status: number, msg: string): Error => Object.assign(new Error(msg), { status });
const rows = (x: unknown): Row[] => (Array.isArray(x) ? (x as Row[]) : []);
const str = (x: unknown): string => (typeof x === 'string' ? x : x == null ? '' : String(x));

/** Small cache that also shares a request already on its way, to stay gentle on Shopmonkey. */
function cached<T>(ttl: number) {
  const m = new Map<string, { at: number; p: Promise<T> }>();
  return {
    get(key: string, make: () => Promise<T>): Promise<T> {
      const hit = m.get(key);
      if (hit && Date.now() - hit.at < ttl) return hit.p;
      if (m.size > 300) m.clear();
      const p = make(); m.set(key, { at: Date.now(), p });
      p.catch(() => { if (m.get(key)?.p === p) m.delete(key); });
      return p;
    },
    drop: (key: string) => { m.delete(key); },
    clear: () => m.clear(),
  };
}
const orders = cached<Row>(60_000), inspections = cached<Row[]>(20_000), todays = cached<Row[]>(120_000), templates = cached<Row[]>(600_000), columns = cached<string>(3_600_000);
export function _clear(): void { for (const c of [orders, inspections, todays, templates, columns]) c.clear(); notFound.clear(); }

export const getOrder = (id: string): Promise<Row> => orders.get(id, () => shopmonkeyRequest<Row>('GET', `/order/${sp(id)}`));
export const freshOrder = (id: string): Promise<Row> => { orders.drop(id); return getOrder(id); };

export function firstName(o: Row): string {
  const c = (o.customer ?? {}) as Row;
  return str(c.firstName) || str(c.companyName) || str(o.generatedCustomerName).split(' ')[0];
}
/** Order names made by the online scheduler start with the customer's full name; keep only the work. */
export function title(o: Row): string {
  const n = str(o.generatedName) || str(o.name) || str(o.coalescedName);
  if (!n.startsWith('[Scheduler]')) return n;
  return n.split(' / ').slice(2).join(' / ');
}

function card(o: Row, start?: string): Row {
  return {
    id: o.id, number: str(o.number), vehicle: str(o.generatedVehicleName) || 'Vehicle not set', first: firstName(o), title: title(o), start,
    hours: Number(o.totalLaborHours ?? 0), inspection: o.inspectionStatus, techs: Array.isArray(o.assignedTechnicianIds) ? o.assignedTechnicianIds : [],
  };
}

async function inPool<T, R>(list: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]); } }));
  return out;
}

async function inProgress(): Promise<Row[]> {
  const id = await columns.get('progress', async () => {
    const list = await shopmonkeyRequest<Row[]>('GET', '/workflow_status');
    const hit = rows(list).find((s) => /in progress/i.test(str(s.name)));
    if (!hit) throw new Error('No "In Progress" column in Shopmonkey');
    return str(hit.id);
  });
  const r = await shopmonkeyRequest<unknown>('GET', `/workflow/list/${sp(id)}`, undefined, { limit: '100' });
  const list = Array.isArray(r) ? rows(r) : rows((r as Row)?.orders);
  // Shopmonkey ignores some filters, so check the column here too.
  return list.filter((o) => o.archived !== true && o.deleted !== true && (o.workflowStatusId == null || o.workflowStatusId === id));
}

/** Today's appointments plus everything in the In Progress column. The phone sends its own start and end of day. */
export async function today(user: TechUser, from: string, to: string): Promise<Row> {
  const a = Date.parse(from), b = Date.parse(to);
  if (!(b > a) || b - a > 26 * 3600_000) throw fail(400, 'Bad day');
  const problems: string[] = [];
  const list = await todays.get(`${from}|${to}`, async () => {
    const loc = getDefaultLocationId();
    const [ap, pr] = await Promise.allSettled([
      shopmonkeyRequest<Row[]>('POST', '/appointment/search', { where: { startDate: { gte: new Date(a).toISOString(), lte: new Date(b).toISOString() }, ...(loc ? { locationId: loc } : {}) }, limit: 60 }),
      inProgress(),
    ]);
    if (ap.status === 'rejected' && pr.status === 'rejected') throw ap.reason as Error;
    const byId = new Map<string, Row>();
    const working = pr.status === 'fulfilled' ? pr.value : [];
    const known = new Map(working.map((o) => [str(o.id), o]));
    const appts = (ap.status === 'fulfilled' ? rows(ap.value) : [])
      .filter((x) => x.orderId && !/cancel|declin/i.test(str(x.confirmationStatus)) && !x.cancellationNote)
      .filter((x) => { const t = Date.parse(str(x.startDate)); return t >= a && t <= b; })
      .sort((x, y) => str(x.startDate).localeCompare(str(y.startDate)));
    await inPool(appts.slice(0, 40), 2, async (x) => {
      const id = str(x.orderId);
      try { const o = known.get(id) ?? (await getOrder(id)); if (o.deleted !== true && !byId.has(id)) byId.set(id, card(o, str(x.startDate))); } catch { /* skip one bad order */ }
    });
    for (const o of working) if (!byId.has(str(o.id))) byId.set(str(o.id), card(o));
    const out = [...byId.values()].sort((x, y) => str(x.start ?? '9').localeCompare(str(y.start ?? '9')));
    if (ap.status === 'rejected') out.push({ problem: "Today's appointments didn't load." });
    if (pr.status === 'rejected') out.push({ problem: "The In Progress list didn't load." });
    return out;
  });
  const jobs = list.filter((x) => { if (x.problem) { problems.push(str(x.problem)); return false; } return true; });
  const strip = ({ techs: _t, ...rest }: Row): Row => rest;
  const has = (j: Row) => (j.techs as string[]).length > 0;
  const mine = user.shopId ? jobs.filter((j) => (j.techs as string[]).includes(user.shopId!)) : [];
  return {
    mine: mine.map(strip), open: jobs.filter((j) => !has(j)).map(strip),
    others: jobs.filter((j) => has(j) && !mine.includes(j)).map(strip), problems,
  };
}

const notFound = new Map<string, number>();
const finding = new Map<string, Promise<string>>();
export function findJob(q: string): Promise<string> {
  const n = q.replace(/[^0-9]/g, '');
  if (!n || n.length > 10) return Promise.reject(fail(400, 'Type the RO number.'));
  const none = (): Error => fail(404, `No job ${n} found. Check the number.`);
  // Searching for a number that doesn't exist reads the whole order list, so don't repeat it straight away.
  if ((notFound.get(n) ?? 0) > Date.now()) return Promise.reject(none());
  let p = finding.get(n);
  if (!p) {
    p = findOrderByNumber(n).then((o) => { if (!o) { if (notFound.size > 500) notFound.clear(); notFound.set(n, Date.now() + 120_000); throw none(); } return str(o.id); }).finally(() => finding.delete(n));
    finding.set(n, p);
  }
  return p;
}

const itemOut = (i: Row, preset: Record<string, true>): Row => ({
  id: i.id, name: str(i.name), status: STATUSES.includes(i.status as never) && !preset[str(i.id)] ? i.status : null, note: str(i.message),
});
export async function inspectionOut(i: Row): Promise<Row> {
  const { preset } = await load();
  const items = rows(i.items).slice().sort((a, b) => Number(a.ordinal ?? 0) - Number(b.ordinal ?? 0));
  return { id: i.id, name: str(i.name) || 'Inspection', completed: i.completed === true, items: items.map((x) => itemOut(x, preset)) };
}

/** The order's inspections, with items. Results are checked against the order, because list filters can be ignored. */
export function getInspections(o: Row, fresh = false): Promise<Row[]> {
  const id = str(o.id);
  if (fresh) inspections.drop(id);
  return inspections.get(id, async () => {
    const own = (x: unknown) => rows(x).filter((i) => i.orderId === id);
    let found = own(await shopmonkeyRequest<Row[]>('GET', '/inspection', undefined, { where: JSON.stringify({ orderId: id }), limit: '25' }));
    if (!found.length && Number(o.inspectionCount ?? 0) > 0) {
      found = own(await shopmonkeyRequest<Row[]>('GET', '/inspection', undefined, { orderId: id, limit: '100' }).catch(() => []));
      if (!found.length) throw fail(502, "This job has an inspection, but Shopmonkey didn't return it. Open it in Shopmonkey for now.");
    }
    return inPool(found, 2, async (i) => (rows(i.items).length ? i : shopmonkeyRequest<Row>('GET', `/inspection/${sp(str(i.id))}`)));
  });
}

export async function job(id: string): Promise<Row> {
  const o = await freshOrder(id);
  if (o.deleted === true) throw fail(404, 'That job was deleted.');
  const services = rows(await shopmonkeyRequest<Row[]>('GET', `/order/${sp(id)}/service`));
  let ins: Row[] = [], problem: string | undefined;
  try { ins = await getInspections(o, true); } catch (e) { problem = (e as Error).message; }
  const v = (o.vehicle ?? {}) as Row;
  const km = Number(o.mileageIn ?? v.mileage ?? 0);
  return {
    id: o.id, number: str(o.number), status: o.status, vehicle: str(o.generatedVehicleName) || 'Vehicle not set', first: firstName(o), complaint: str(o.complaint),
    vin: str(v.vin), plate: str(v.licensePlate), odometer: km > 0 ? `${km.toLocaleString('en-CA')} ${v.mileageUnit === 'Mile' ? 'mi' : 'km'}` : '',
    total: typeof o.totalCostCents === 'number' ? o.totalCostCents / 100 : null, canEdit: !editBlock(o), blocked: editBlock(o),
    services: services.map((s) => ({
      id: s.id, name: str(s.name), note: str(s.note), recommended: s.recommended === true, declined: s.authorizationStatus === 'Declined',
      hours: rows(s.labors).reduce((n, l) => n + Number(l.hours ?? 0), 0),
      dollars: (Number(s.calculatedLaborCents ?? 0) + Number(s.calculatedPartsCents ?? 0) + Number(s.calculatedTiresCents ?? 0) + Number(s.calculatedFeeCents ?? 0)) / 100,
      parts: [...rows(s.parts), ...rows(s.tires)].map((p) => ({ name: str(p.name), number: str(p.partNumber), qty: Number(p.quantity ?? 1) })),
    })),
    inspections: await Promise.all(ins.map(inspectionOut)), inspectionProblem: problem,
  };
}

export const listTemplates = (): Promise<Row[]> => templates.get('all', async () =>
  rows(await shopmonkeyRequest<Row[]>('GET', '/inspection_template', undefined, { limit: '50' })).filter((t) => t.deleted !== true).map((t) => ({ id: t.id, name: str(t.name), items: rows(t.items).length })));

const BASIC = ['Front brakes', 'Rear brakes', 'Tires', 'Battery', 'Fluids and leaks', 'Suspension and steering', 'Lights and wipers', 'Filters'];

/* One change at a time per order, so two quick taps can't start two inspections. */
const chains = new Map<string, Promise<unknown>>();
export function inOrder<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(orderId) ?? Promise.resolve()).catch(() => {}).then(fn);
  chains.set(orderId, run);
  void run.catch(() => {}).finally(() => { if (chains.get(orderId) === run) chains.delete(orderId); });
  return run;
}

export async function editable(id: string, fresh = false): Promise<Row> {
  const o = fresh ? await freshOrder(id) : await getOrder(id);
  const why = editBlock(o);
  if (why) throw fail(409, why);
  return o;
}

export const startInspection = (orderId: string, templateId?: string): Promise<Row> => inOrder(orderId, async () => {
  const o = await editable(orderId, true);
  const have = await getInspections(o, true);
  if (have.length) return inspectionOut(have[0]);
  const loc = getDefaultLocationId();
  const body: Row = { orderId, ...(loc ? { locationId: loc } : {}) };
  if (templateId) {
    const t = (await listTemplates()).find((x) => x.id === templateId);
    if (!t) throw fail(400, 'That inspection template is gone. Pick another.');
    body.fromInspectionTemplateId = templateId; body.name = t.name;
  } else { body.name = 'Vehicle inspection'; body.items = BASIC.map((name, ordinal) => ({ name, ordinal })); }
  const made = await shopmonkeyRequest<Row>('POST', '/inspection', body);
  const full = await shopmonkeyRequest<Row>('GET', `/inspection/${sp(str(made.id))}`);
  // A template can arrive with statuses already filled in. Those aren't checks, so show them as not done.
  const s = await load(); let any = false;
  for (const i of rows(full.items)) if (STATUSES.includes(i.status as never)) { s.preset[str(i.id)] = true; any = true; }
  if (any) await save();
  inspections.drop(orderId); orders.drop(orderId);
  return inspectionOut(full);
});

/** Save one item. When every item has a status, the inspection is marked complete. */
export const saveItem = (user: TechUser, orderId: string, inspectionId: string, itemId: string, status: string | null, note: string): Promise<{ inspection: Row; order: Row }> => inOrder(orderId, async () => {
  if (status !== null && !STATUSES.includes(status as never)) throw fail(400, 'Bad status');
  const o = await editable(orderId);
  let ins = (await getInspections(o)).find((i) => i.id === inspectionId);
  if (!rows(ins?.items).some((i) => i.id === itemId)) ins = (await getInspections(o, true)).find((i) => i.id === inspectionId);
  const item = rows(ins?.items).find((i) => i.id === itemId);
  if (!ins || !item) throw fail(404, 'That inspection item is gone from Shopmonkey.');
  const body: Row = { message: note.slice(0, 2000) };
  if (status) body.status = status;
  if (user.shopId) body.inspectorUserId = user.shopId;
  await shopmonkeyRequest<Row>('PUT', `/inspection/${sp(inspectionId)}/item/${sp(itemId)}`, body);
  const s = await load();
  if (status && s.preset[itemId]) { delete s.preset[itemId]; await save(); }
  item.message = body.message; if (status) item.status = status;
  let out = await inspectionOut(ins);
  const allSet = (x: Row) => rows(x.items).length > 0 && rows(x.items).every((i) => i.status);
  if (!out.completed && allSet(out)) {
    // Someone else may be working on the same inspection: read it again before calling it complete.
    ins = (await getInspections(o, true)).find((i) => i.id === inspectionId) ?? ins;
    out = await inspectionOut(ins);
    if (!out.completed && allSet(out)) {
      await shopmonkeyRequest('PUT', `/inspection/${sp(inspectionId)}`, { completed: true, completedDate: new Date().toISOString(), ...(user.shopId ? { completedById: user.shopId } : {}) });
      ins.completed = true; out.completed = true; todays.clear();
    }
  }
  return { inspection: out, order: o };
});
