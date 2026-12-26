// A pretend Shopmonkey and Claude for the tech tool's tests. Everything here is made up.
import { randomUUID } from 'node:crypto';
type Row = Record<string, any>;
export const ID = { open: '10000000-0000-4000-8000-000000000001', paid: '10000000-0000-4000-8000-000000000002', other: '10000000-0000-4000-8000-000000000003', tpl: '20000000-0000-4000-8000-000000000001', kamal: '30000000-0000-4000-8000-000000000001', mike: '30000000-0000-4000-8000-000000000002', col: '40000000-0000-4000-8000-000000000001' };

export const SVC1 = '50000000-0000-4000-8000-000000000001', SVC = '50000000-0000-4000-8000-000000000002';
export function fakeWorld() {
  const now = Date.now();
  const cust = (first: string) => ({ firstName: first, lastName: 'Secretname', phoneNumbers: [{ number: '6045550199' }], emails: [{ email: 'x@secret.test' }] });
  const order = (id: string, number: string, veh: string, extra: Row = {}): Row => ({ id, number, status: 'RepairOrder', customerId: 'c1', customer: cust('Priya'), generatedCustomerName: 'Priya Secretname', generatedVehicleName: veh, generatedName: 'Rear brakes and 1 more', assignedTechnicianIds: [], inspectionCount: 0, inspectionStatus: 'None', invoiceLockState: 'Unlocked', paid: false, totalLaborHours: 1.5, totalCostCents: 45000, complaint: 'Grinding from the back when braking.', vehicle: { year: 2017, make: 'Nissan', model: 'Rogue', vin: '5N1AT2MV0HC000000', mileage: 142300, mileageUnit: 'Kilometer' }, workflowStatusId: ID.col, ...extra });
  const w = {
    orders: [order(ID.open, '1042', '2017 Nissan Rogue SV', { assignedTechnicianIds: [ID.kamal] }), order(ID.paid, '1038', '2014 Mazda 3', { status: 'Invoice', paid: true, workflowStatusId: 'zzz' }), order(ID.other, '1050', '2021 Toyota RAV4', { generatedName: null, name: '[Scheduler] Priya Secretname / 2021 Toyota RAV4 / Tire swap' })] as Row[],
    services: { [ID.open]: [{ id: SVC1, name: 'Rear brake pads and rotors', recommended: false, labors: [{ id: 'l1', name: 'Rear brakes', hours: 1.5, technicianId: ID.kamal }], parts: [{ id: 'p1', name: 'Rear pads', quantity: 1 }], calculatedLaborCents: 27000, calculatedPartsCents: 18000 }], [ID.paid]: [], [ID.other]: [{ id: SVC, name: 'Tire swap', recommended: false, labors: [{ id: 'l2', name: 'Swap', hours: 1, technicianId: null }], parts: [], calculatedLaborCents: 12000 }] } as Record<string, Row[]>,
    inspections: [] as Row[], log: [] as string[], models: [] as Row[], jobs: null as null | ((msg: Row) => Row[]), sort: null as null | Row, down: false, ignoreWhere: false, clock: [] as Row[], noService: false, apptQuery: null as Row | null,
    users: [['kamal', 'Kamal', 'Rana'], ['mike', 'Mike', 'M']].map(([k, firstName, lastName]) => ({ id: (ID as Row)[k], firstName, lastName, email: `${k}@shop.test`, active: true, assignedTechnician: true })).concat([{ id: '30000000-0000-4000-8000-000000000009', firstName: 'Grace', lastName: 'Ads', email: 'g@x.test', active: true, assignedTechnician: false }]) as Row[],
    template: { id: ID.tpl, name: 'Standard inspection', items: ['Front brakes', 'Rear brakes', 'Suspension', 'Battery'].map((name, ordinal) => ({ name, ordinal, status: name === 'Battery' ? 'Green' : null })) },
  };
  const mk = (b: Row): Row => {
    const id = randomUUID(), src = b.fromInspectionTemplateId ? w.template.items : b.items ?? [];
    const i = { id, orderId: b.orderId, name: b.name, completed: false, items: src.map((x: Row) => ({ id: randomUUID(), inspectionId: id, name: x.name, ordinal: x.ordinal, status: x.status ?? null, message: null, files: [] })) };
    w.inspections.push(i); const o = w.orders.find((x) => x.id === b.orderId)!; o.inspectionCount++; o.inspectionStatus = 'NotCompleted'; return i;
  };
  function shop(method: string, path: string, q: URLSearchParams, b: any): unknown {
    let m: RegExpMatchArray | null;
    if (path === '/appointment/search') {
      w.apptQuery = b; const at = (h: number) => new Date(now + h * 3600e3).toISOString();
      const appt = (id: string, orderId: string | null, from: number, to: number, extra: Row = {}): Row => { const o = w.orders.find((x) => x.id === orderId); return { id, orderId, customerId: 'c1', customer: cust('Priya'), order: o ? (({ customer: _c, ...r }) => r)(o as Row) : null, vehicle: { year: 2015, make: 'Ford', model: 'Focus' }, technicians: [], startDate: at(from), endDate: at(to), ...extra }; };
      return [appt('a1', ID.open, 0, 1, { confirmationStatus: 'Confirmed' }), appt('a2', ID.other, 0.1, 1), appt('a3', ID.paid, 0, 1, { confirmationStatus: 'Cancelled' }), appt('old', ID.paid, -40, -39), appt('lunch', null, 0, 1, { customerId: null, customer: null }), appt('new', null, 0.2, 1)];
    }
    if (path === '/user') return w.users;
    if (path === '/timesheet/search') { if (typeof b.where.inProgress !== 'object') return undefined; return w.clock.filter((t) => b.where.technicianId.in.includes(t.technicianId) && t.inProgress === b.where.inProgress.equals); }
    if (path === '/timesheet/clock_in') { if (w.noService && b.activity !== 'Order') return undefined; const t = { id: randomUUID(), clockIn: new Date().toISOString(), clockOut: null, inProgress: true, ...b }; w.clock.push(t); return { current: t }; }
    if ((m = path.match(/^\/timesheet\/([^/]+)\/clock_out$/))) { const t = w.clock.find((x) => x.id === m![1])!; t.inProgress = false; t.clockOut = new Date().toISOString(); return t; }
    if (path === '/inspection_template') return [w.template];
    if (path === '/order' && method === 'GET') return w.orders.map((o) => o);
    if ((m = path.match(/^\/order\/([^/]+)$/)) && method === 'GET') return w.orders.find((o) => o.id === m![1]);
    if ((m = path.match(/^\/order\/([^/]+)\/service$/))) {
      const list = w.services[m[1]];
      if (method === 'POST') { for (const x of b) list.push({ id: randomUUID(), labors: [], parts: [], calculatedLaborCents: 0, calculatedPartsCents: 0, recommended: false, hidden: false, ...x }); }
      return list;
    }
    if ((m = path.match(/^\/order\/([^/]+)\/service\/([^/]+)$/)) && method === 'PUT') { const s = w.services[m[1]].find((x) => x.id === m![2])!; Object.assign(s, b); return s; }
    if ((m = path.match(/^\/order\/([^/]+)\/service\/([^/]+)\/(labor|part)(?:\/([^/]+))?$/))) {
      const s = w.services[m[1]].find((x) => x.id === m![2])!, k = m[3] === 'labor' ? 'labors' : 'parts';
      let line = s[k].find((x: Row) => x.id === m![4]); if (!line) { line = { id: randomUUID() }; s[k].push(line); } Object.assign(line, b);
      s.calculatedLaborCents = s.labors.reduce((n: number, l: Row) => n + l.hours * (l.rateCents ?? 18000), 0); s.calculatedPartsCents = s.parts.reduce((n: number, p: Row) => n + p.quantity * p.retailCostCents, 0);
      return line;
    }
    if (path === '/inspection' && method === 'GET') { const id = q.get('where') ? JSON.parse(q.get('where')!).orderId : q.get('orderId'); return w.ignoreWhere ? [{ id: 'x', orderId: 'someone-else', items: [] }] : w.inspections.filter((i) => i.orderId === id).map(({ items: _i, ...r }) => r); }
    if (path === '/inspection' && method === 'POST') return mk(b);
    if ((m = path.match(/^\/inspection\/([^/]+)$/))) { const i = w.inspections.find((x) => x.id === m![1])!; if (method === 'PUT') { Object.assign(i, b); if (b.completed) w.orders.find((o) => o.id === i.orderId)!.inspectionStatus = 'Completed'; } return i; }
    if ((m = path.match(/^\/inspection\/([^/]+)\/item$/)) && method === 'POST') { const it = { id: randomUUID(), inspectionId: m[1], files: [], ...b }; w.inspections.find((x) => x.id === m![1])!.items.push(it); return it; }
    if ((m = path.match(/^\/inspection\/([^/]+)\/item\/([^/]+)$/)) && method === 'PUT') { const it = w.inspections.find((x) => x.id === m![1])!.items.find((x: Row) => x.id === m![2]); Object.assign(it, b); return it; }
    if (path.startsWith('/customer/')) return { id: 'c1', firstName: 'Priya', gstExempt: false, pstExempt: false };
    return undefined;
  }
  const real = globalThis.fetch;
  const stub = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
    const ok = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return real(input, init);
    if (url.hostname === 'api.anthropic.com') {
      const b = JSON.parse(String(init?.body)); w.models.push(b);
      if (['tool', 'any'].includes(b.tool_choice?.type)) return ok({ type: 'error', error: { message: 'tool_choice: type "tool" and "any" are not supported for this model.' } }, 400); // like the real one
      if (b.output_config) return ok({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(w.sort ?? { results: [], extras: [] }) }] });
      const msg = JSON.parse(b.messages[0].content);
      return ok({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'submit_jobs', input: { jobs: w.jobs ? w.jobs(msg) : msg.findings.map((f: Row) => ({ itemIds: [f.itemId], alreadyOnJob: false, name: `${f.item} repair`, note: f.technicianNote, labor: [{ name: 'Replace', hours: 1, rateDollars: 180 }], parts: [{ name: 'Part', quantity: 1, retailPriceDollars: 80.18, wholesaleCostDollars: 44.1 }] })) } }] });
    }
    if (url.hostname === 'api.shopmonkey.cloud') {
      if (w.down) return ok({ success: false, message: 'bad' }, 400);
      const p = url.pathname.replace('/v3', ''), method = init?.method ?? 'GET'; w.log.push(`${method} ${p}`);
      const d = shop(method, p, url.searchParams, init?.body ? JSON.parse(String(init.body)) : undefined);
      return d === undefined ? ok({ success: false, message: `no ${method} ${p}` }, 404) : ok({ success: true, data: structuredClone(d) });
    }
    return ok({ success: false }, 404);
  }) as typeof fetch;
  globalThis.fetch = stub;
  return { ...w, w, writes: () => w.log.filter((x) => !x.startsWith('GET') && !x.includes('/search')), restore: () => { globalThis.fetch = real; }, real };
}
