// TJ Shop (the side-built shop system): totals, rules, the Shopmonkey-compatible API, and the
// estimator's own Shopmonkey tools running against it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store, matches } from '../shop/db.js';
import { Shop } from '../shop/core.js';
import { orderTotals, DEFAULT_SETTINGS } from '../shop/totals.js';
import { createShop, hashPassword } from '../shop/server.js';

const KEY = 'test-key-0123456789-abcdefghij';

function fresh() { return new Shop(new Store(':memory:')); }

test('totals match real estimate #5463 to the cent (CR-V lower control arms)', () => {
  const t = orderTotals({}, [{ service: { name: 'Front lower control arms' }, lines: {
    labors: [{ hours: 4.3, rateCents: 18000 }], parts: [{ quantity: 1, retailCostCents: 50334, wholesaleCostCents: 27684 }], tires: [], fees: [], subcontracts: [] } }], DEFAULT_SETTINGS);
  assert.equal(t.laborCents, 77400);
  assert.equal(t.partsCents, 50334);
  assert.equal(t.shopSuppliesCents, 5999);
  assert.equal(t.epaCents, 1208);
  assert.equal(t.gstCents, 6747);
  assert.equal(t.pstCents, 9446);
  assert.equal(t.totalCostCents, 151134);
  assert.equal((t.profitability.parts as { profitCents: number }).profitCents, 50334 - 27684);
});

test('parts with only a cost are priced at cost / 0.55; customer exemptions win', () => {
  const s = fresh();
  const c = s.createCustomer({ firstName: 'Pat', lastName: 'Lee', pstExempt: true, noShopSupplies: true });
  const o = s.createOrder({ customerId: c.id });
  const svc = s.addService(String(o.id), { name: 'Brakes' });
  const p = s.addLine('part', String(o.id), String(svc.id), { name: 'Pads', wholesaleCostCents: 5500 });
  assert.equal(p.retailCostCents, 10000);
  const after = s.store.get('order', String(o.id))!;
  assert.equal(after.shopSuppliesCents, 0);
  assert.equal(after.pstCents, 0);
  assert.equal(after.epaCents, 240);
  assert.equal(after.gstCents, Math.round((10000 + 240) * 0.05));
});

test('new customers default to BC; declined jobs leave the total, recommended ones stay visible', () => {
  const s = fresh();
  const c = s.createCustomer({ firstName: 'Sam', lastName: 'Wu' });
  assert.equal(c.state, 'BC');
  const o = s.createOrder({ customerId: c.id });
  const a = s.addService(String(o.id), { name: 'Oil change' });
  s.addLine('labor', String(o.id), String(a.id), { name: 'Oil change', hours: 0.5 });
  const b = s.addService(String(o.id), { name: 'BG Engine & Fuel', recommended: true });
  s.addLine('fee', String(o.id), String(b.id), { name: 'BG kit', amountCents: 14600 });
  let t = s.store.get('order', String(o.id))!;
  assert.equal(t.laborCents, 9000);
  assert.equal(t.recommendedCostCents, 14600);
  s.updateService(String(o.id), String(b.id), { authorizationStatus: 'Declined' });
  t = s.store.get('order', String(o.id))!;
  assert.equal(t.feesCents, 0);
  assert.equal(t.declinedCostCents, 14600);
  assert.equal(s.services(String(o.id)).length, 2);
});

test('estimate -> work order -> invoice; locked and paid invoices never change', () => {
  const s = fresh();
  const o = s.createOrder({});
  const id = String(o.id);
  assert.equal(o.status, 'Estimate');
  assert.equal(typeof o.number, 'number');
  const svc = s.addService(id, { name: 'Diag' });
  s.addLine('labor', id, String(svc.id), { name: 'Diagnostic', hours: 1 });
  assert.equal(s.updateOrder(id, { status: 'RepairOrder' }).authorized, true);
  const inv = s.updateOrder(id, { status: 'Invoice' });
  assert.equal(inv.invoiceLockState, 'Locked');
  assert.throws(() => s.addService(id, { name: 'More' }), /locked/);
  s.updateOrder(id, { invoiceLockState: 'Unlocked' });
  s.addService(id, { name: 'More' });
  const total = Number(s.store.get('order', id)!.totalCostCents);
  assert.throws(() => s.addPayment({ orderId: id, amountCents: total + 1 }), /still owing/);
  s.addPayment({ orderId: id, amountCents: total, method: 'Card' });
  const paid = s.store.get('order', id)!;
  assert.equal(paid.paid, true);
  assert.equal(paid.remainingCostCents, 0);
  assert.throws(() => s.addService(id, { name: 'After paid' }), /payments/);
  assert.throws(() => s.updateOrder(id, { status: 'Estimate' }), /payments/);
  assert.throws(() => s.deleteOrder(id), /Only an unpaid estimate/);
});

test('a tech can mark labour complete on an open order, and the date is kept', () => {
  const s = fresh();
  const o = s.createOrder({}); const id = String(o.id);
  const svc = s.addService(id, { name: 'Brakes' });
  const l = s.addLine('labor', id, String(svc.id), { name: 'Pads', hours: 1.4, technicianId: 'tech1' });
  const done = s.updateLine('labor', id, String(svc.id), String(l.id), { completed: true });
  assert.equal(done.completed, true);
  assert.ok(done.completedDate);
  assert.deepEqual(s.store.get('order', id)!.assignedTechnicianIds, ['tech1']);
});

test('canned services copy their lines onto the order', () => {
  const s = fresh();
  const cs = s.createCanned({ name: 'Front pads', labors: [{ name: 'Front pads', hours: 1.4 }], parts: [{ name: 'Pads', wholesaleCostCents: 4400 }] });
  assert.equal(cs.calculatedLaborCents, 25200);
  const o = s.createOrder({});
  const svc = s.addService(String(o.id), { fromCannedServiceId: cs.id });
  assert.equal((svc.labors as unknown[]).length, 1);
  assert.equal((svc.parts as { retailCostCents: number }[])[0].retailCostCents, 8000);
});

test('inspections from a template finish when every item has a status', () => {
  const s = fresh();
  const t = s.store.insert('inspection_template', { name: 'Basic', items: [{ name: 'Tires' }, { name: 'Brakes' }] });
  const o = s.createOrder({});
  const i = s.createInspection({ orderId: o.id, fromInspectionTemplateId: t.id });
  const [a, b] = i.items as { id: string }[];
  s.updateInspectionItem(String(i.id), a.id, { status: 'Green' });
  assert.equal(s.store.get('order', String(o.id))!.inspectionStatus, 'InProgress');
  s.updateInspectionItem(String(i.id), b.id, { status: 'Red', message: 'Pads at 2 mm' });
  assert.equal(s.inspection(String(i.id)).completed, true);
  assert.equal(s.store.get('order', String(o.id))!.inspectionStatus, 'Completed');
});

test('duplicate VINs are refused; phone search ignores formatting', () => {
  const s = fresh();
  s.createVehicle({ vin: '5j6re4h33bl000001', year: 2011, make: 'Honda', model: 'CR-V' });
  assert.throws(() => s.createVehicle({ vin: '5J6RE4H33BL000001' }), /already exists/);
  s.createCustomer({ firstName: 'Al', lastName: 'Ng', phoneNumbers: [{ number: '(604) 555-0199' }] });
  assert.equal(s.findCustomersByPhone('+1 604 555 0199').length, 1);
});

test('where filters work like Shopmonkey search', () => {
  const r = { status: 'Invoice', invoicedDate: '2026-12-20T18:00:00Z', number: 5463, tags: ['a', 'b'] };
  assert.ok(matches(r, { status: 'Invoice' }));
  assert.ok(matches(r, { invoicedDate: { gte: '2026-12-20T00:00:00Z', lt: '2026-12-21T00:00:00Z' } }));
  assert.ok(matches(r, { status: { in: ['RepairOrder', 'Invoice'] } }));
  assert.ok(matches(r, { number: '5463' }));
  assert.ok(matches(r, { tags: 'b' }));
  assert.ok(!matches(r, { OR: [{ status: 'Estimate' }, { number: 1 }] }));
});

test('API: key needed, Shopmonkey reply shape, sign-in, and cross-site posts blocked', async () => {
  const { server, shop } = createShop({ dbFile: ':memory:', apiKeys: [KEY], secret: 's'.repeat(32) });
  shop.store.insert('user', { firstName: 'Jo', email: 'jo@example.com', role: 'admin', active: true, passwordHash: hashPassword('correct horse') });
  const srv = server().listen(0); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/v3/order`)).status, 401);
    const r = await fetch(`${base}/v3/order`, { headers: { Authorization: `Bearer ${KEY}` } });
    const j = await r.json() as { success: boolean; data: unknown[]; meta: { total: number } };
    assert.equal(j.success, true); assert.deepEqual(j.data, []); assert.equal(j.meta.total, 0);
    const bad = await fetch(`${base}/shop/login`, { method: 'POST', body: JSON.stringify({ email: 'jo@example.com', password: 'nope' }) });
    assert.equal(bad.status, 401);
    const good = await fetch(`${base}/shop/login`, { method: 'POST', body: JSON.stringify({ email: 'JO@example.com', password: 'correct horse' }) });
    const cookie = String(good.headers.get('set-cookie')).split(';')[0];
    const cols = await (await fetch(`${base}/v3/workflow_status`, { headers: { cookie } })).json() as { data: { name: string }[] };
    assert.equal(cols.data[0].name, 'Estimates');
    assert.equal(cols.data.at(-1)!.name, 'Done');
    assert.equal((await fetch(`${base}/v3/order`, { method: 'POST', headers: { cookie }, body: '{}' })).status, 403);
    const made = await fetch(`${base}/v3/order`, { method: 'POST', headers: { cookie, 'X-Shop': '1' }, body: '{}' });
    assert.equal(made.status, 200);
    const users = await (await fetch(`${base}/v3/user`, { headers: { cookie } })).json() as { data: Record<string, unknown>[] };
    assert.equal(users.data[0].passwordHash, undefined);
    const lock = await fetch(`${base}/v3/order/nope/service`, { method: 'POST', headers: { Authorization: `Bearer ${KEY}` }, body: '[{"name":"x"}]' });
    assert.equal(lock.status, 404);
    assert.equal(((await lock.json()) as { success: boolean }).success, false);
  } finally { srv.close(); }
});

test("the estimator's own Shopmonkey tools work against TJ Shop", async () => {
  const { server, shop } = createShop({ dbFile: ':memory:', apiKeys: [KEY], secret: 's'.repeat(32) });
  const srv = server().listen(0);
  process.env.SHOPMONKEY_BASE_URL = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v3`;
  process.env.SHOPMONKEY_API_KEY = KEY;
  const { runTool } = await import('../registry.js');
  const text = (r: unknown) => r as Record<string, unknown>;
  // Tools the Claude connector has but the estimate website doesn't list.
  const tool = async (mod: string, name: string, args: Record<string, unknown>) => {
    const m = await import(`../tools/${mod}.js`) as { handlers: Record<string, (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>> };
    const r = await m.handlers[name](args);
    assert.ok(!r.isError, r.content[0].text);
    try { return JSON.parse(r.content[0].text) as Record<string, unknown>; } catch { return {}; }
  };
  try {
    const cust = text(await runTool('create_customer', { firstName: 'Dylan', lastName: 'Test', email: 'dylan@example.com', phone: '6045550142' }));
    const customerId = String((cust.id ?? (cust.customer as Record<string, unknown>)?.id));
    assert.ok(shop.store.get('customer', customerId));
    const veh = text(await runTool('create_vehicle', { customerId, year: 2013, make: 'Honda', model: 'CR-V', licensePlate: 'AB123C' }));
    const vehicleId = String((veh.vehicle as Record<string, unknown>).id);
    assert.equal(veh.ownerLinked, true);
    assert.deepEqual(shop.store.get('vehicle', vehicleId)!.customerIds, [customerId]);
    assert.ok(shop.store.get('vehicle', vehicleId));

    const est = text(await runTool('create_estimate', { customerId, vehicleId, complaint: 'Clunk over bumps', services: [{
      name: 'Front lower control arms',
      labor: [{ name: 'Replace both front lower control arms', hours: 4.3, rateDollars: 180 }],
      parts: [{ name: 'Lower control arm pair', retailPriceDollars: 503.34, wholesaleCostDollars: 276.84 }],
    }] }));
    const order = (est.order ?? est) as Record<string, unknown>;
    const orderId = String(order.id ?? est.orderId);
    const stored = shop.store.get('order', orderId)!;
    assert.equal(stored.totalCostCents, 151134);
    assert.equal(stored.generatedVehicleName, '2013 Honda CR-V');

    const found = text(await runTool('find_order_by_number', { number: String(stored.number) }));
    assert.match(JSON.stringify(found), new RegExp(orderId));

    const services = shop.services(orderId);
    const techId = String(shop.store.insert('user', { firstName: 'Dylan', technician: true, active: true }).id);
    await tool('labor', 'assign_technician', { orderId, serviceId: services[0].id, technicianId: techId });
    assert.equal(shop.services(orderId)[0].labors && (shop.services(orderId)[0].labors as { technicianId: string }[])[0].technicianId, techId);

    await tool('appointments', 'create_appointment', { customerId, vehicleId, orderId, name: 'Control arms', startDate: '2027-01-05T17:00:00Z', endDate: '2027-01-05T22:00:00Z' });
    assert.equal(shop.store.list('appointment').length, 1);
    const appts = await (await fetch(`${process.env.SHOPMONKEY_BASE_URL}/appointment/search`, { method: 'POST', headers: { Authorization: `Bearer ${KEY}` }, body: '{}' })).json() as { data: Record<string, Record<string, unknown>>[] };
    assert.equal(appts.data[0].order.generatedVehicleName, '2013 Honda CR-V', 'appointments carry their order, as Shopmonkey sends them');
    const byPlate = text(await runTool('lookup_vehicle_by_plate', { region: 'BC', plate: 'ab123c' }));
    assert.equal(byPlate.id, vehicleId);

    // The tech tool: open the job, start an inspection, mark an item.
    process.env.DATA_DIR = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'tjshop-'));
    const tech = await import('../tech/shop.js');
    const j = await tech.job(orderId);
    assert.equal(j.canEdit, true);
    assert.equal(j.total, 1511.34);
    const ins = await tech.startInspection(orderId);
    const item = (ins.items as Record<string, unknown>[])[0];
    await tech.saveItem({ name: 'Dylan', role: 'tech', shopId: techId }, orderId, String(ins.id), String(item.id), 'Red', 'Torn ball joint boot');
    const stored2 = shop.store.list('inspection_item', (x) => x.id === item.id)[0];
    assert.equal(stored2.status, 'Red');
    assert.equal(shop.store.get('order', orderId)!.inspectionCount, 1);

    // Authorise, invoice, take payment: the connector's own tools, the shop's own rules.
    await tool('orders', 'update_order', { id: orderId, status: 'RepairOrder' });
    await tool('orders', 'update_order', { id: orderId, status: 'Invoice' });
    assert.equal(shop.store.get('order', orderId)!.invoiceLockState, 'Locked');
    await tool('payments', 'create_payment', { orderId, amountCents: 151134, method: 'Card' });
    assert.equal(shop.store.get('order', orderId)!.paid, true);
  } finally { srv.close(); }
});
