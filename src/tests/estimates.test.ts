import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as estimates from '../tools/estimates.js';
import * as inventory from '../tools/inventory.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require_tmp = () => mkdtempSync(path.join(tmpdir(), 'smest-'));

const originalFetch = globalThis.fetch;

type Mock = { status?: number; body?: unknown };
let queue: Mock[] = [];
let calls: Array<{ method: string; path: string; body?: unknown }> = [];

function mock(responses: Mock[]) {
  queue = [...responses];
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    calls.push({
      method: init?.method ?? 'GET',
      path: url.pathname.replace(/^\/v3/, ''),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const m = queue.shift() ?? { body: { success: true, data: {} } };
    const text = JSON.stringify(m.body ?? { success: true, data: {} });
    return new Response(text, { status: m.status ?? 200, headers: { 'content-length': String(text.length) } });
  }) as typeof fetch;
}

const ok = (data: unknown): Mock => ({ body: { success: true, data } });
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key'; delete process.env.SHOPMONKEY_LOCATION_ID; process.env.DATA_DIR = require_tmp(); });
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

describe('inventory writes', () => {
  it('create_inventory_part converts dollars to cents', async () => {
    mock([ok({ id: 'p1', name: 'Oil filter' })]);
    const r = await inventory.handlers.create_inventory_part({ name: 'Oil filter', retailPriceDollars: 12.99, wholesaleCostDollars: 4.5, quantity: 10 });
    assert.ok(!r.isError);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].path, '/inventory_part');
    assert.deepEqual(calls[0].body, { name: 'Oil filter', quantity: 10, retailCostCents: 1299, wholesaleCostCents: 450 });
  });

  it('adjust_inventory_quantity reads then writes the new total', async () => {
    mock([ok({ id: 'p1', quantity: 3 }), ok({ id: 'p1', quantity: 9 })]);
    const r = parse(await inventory.handlers.adjust_inventory_quantity({ id: 'p1', change: 6, reason: 'Received PO 1042' }));
    assert.equal(r.before, 3);
    assert.equal(r.after, 9);
    assert.equal(calls[1].method, 'PUT');
    assert.deepEqual(calls[1].body, { quantity: 9, activityNote: 'Received PO 1042' });
  });

  it('adjust_inventory_quantity refuses to go below zero and writes nothing', async () => {
    mock([ok({ id: 'p1', quantity: 1 })]);
    const r = await inventory.handlers.adjust_inventory_quantity({ id: 'p1', change: -2 });
    assert.ok(r.isError);
    assert.equal(calls.length, 1);
  });

  it('delete_inventory_part is a soft delete via PATCH', async () => {
    mock([ok({})]);
    await inventory.handlers.delete_inventory_part({ id: 'p1', reason: 'Discontinued' });
    assert.equal(calls[0].method, 'PATCH');
    assert.equal(calls[0].path, '/inventory_part/p1/delete');
  });
});

describe('order line items', () => {
  it('add_labor_to_service sets the rate with a follow-up update', async () => {
    mock([ok({ id: 'o1', customerId: 'c1' }), ok({ id: 'c1' }), ok({ id: 'l1', name: 'Brake labor', hours: 1.5 }), ok({ id: 'l1', rateCents: 15000 })]);
    const r = parse(await estimates.handlers.add_labor_to_service({ orderId: 'o1', serviceId: 's1', name: 'Brake labor', hours: 1.5, rateDollars: 150 }));
    assert.equal(calls[2].path, '/order/o1/service/s1/labor');
    assert.deepEqual(calls[2].body, { name: 'Brake labor', hours: 1.5 });
    assert.equal(calls[3].method, 'PUT');
    assert.equal(calls[3].path, '/order/o1/service/s1/labor/l1');
    assert.deepEqual(calls[3].body, { rateCents: 15000 });
    assert.equal(r.rateCents, 15000);
  });

  it('passes Canadian tax flags through on part lines', async () => {
    mock([ok({ id: 'o1', customerId: 'c1' }), ok({ id: 'c1' }), ok({ id: 'pt1' })]);
    await estimates.handlers.add_part_to_service({ orderId: 'o1', serviceId: 's1', name: 'Pads', taxableGST: true, taxablePST: true });
    assert.deepEqual(calls[2].body, { name: 'Pads', quantity: 1, taxableGST: true, taxablePST: true });
  });

  it('add_part_to_service sends cents and defaults quantity to 1', async () => {
    mock([ok({ id: 'o1', customerId: 'c1' }), ok({ id: 'c1' }), ok({ id: 'pt1' })]);
    await estimates.handlers.add_part_to_service({ orderId: 'o1', serviceId: 's1', name: 'Pads', retailPriceDollars: 89.95 });
    assert.equal(calls[2].path, '/order/o1/service/s1/part');
    assert.deepEqual(calls[2].body, { name: 'Pads', quantity: 1, retailCostCents: 8995 });
  });
});

describe('labor rate fallback', () => {
  it('finds the new labor line by reading the service back when the add response lacks it', async () => {
    mock([
      ok({ id: 'o1', customerId: 'c1' }), ok({ id: 'c1' }),              // order + customer (overrides)
      ok({ id: 'o1', services: [] }),                                    // POST labor: response without the line
      ok([{ id: 's1', labors: [{ id: 'old', name: 'Oil change', createdDate: '2026-01-01' }, { id: 'new', name: 'Oil change', createdDate: '2026-12-21' }] }]),
      ok({ id: 'new', rateCents: 18000 }),                               // PUT rate
    ]);
    const r = parse(await estimates.handlers.add_labor_to_service({ orderId: 'o1', serviceId: 's1', name: 'Oil change', hours: 0.5, rateDollars: 180 }));
    assert.equal(r.rateCents, 18000);
    assert.equal(calls[4].path, '/order/o1/service/s1/labor/new');
    assert.deepEqual(calls[4].body, { rateCents: 18000 });
  });
});

describe('create_estimate', () => {
  it('creates the order, adds a canned and a custom service with lines, then reads it back', async () => {
    mock([
      ok({ id: 'c1' }),                                  // GET customer
      ok({ id: 'o1', number: 1001 }),                    // POST /order
      ok([]),                                            // GET services (before canned)
      ok([{ id: 'x' }]),                                 // POST service (canned)
      ok([{ id: 's1' }]),                                // GET services (after)
      ok([{ id: 's1' }]),                                // GET services (before custom)
      ok([{ id: 'x' }]),                                 // POST service (custom)
      ok([{ id: 's1' }, { id: 's2' }]),                  // GET services (after)
      ok({ id: 'l1', name: 'Diagnose noise' }),          // POST labor
      ok({ id: 'pt1' }),                                 // POST part
      ok({ id: 'o1', number: 1001, status: 'Estimate', totalCostCents: 45000 }), // GET order
    ]);
    const r = await estimates.handlers.create_estimate({
      customerId: 'c1',
      vehicleId: 'v1',
      name: 'Brakes + diag',
      services: [
        { cannedServiceId: 'cs1' },
        { name: 'Diagnose noise', labor: [{ name: 'Diagnose noise', hours: 1 }], parts: [{ name: 'Shop supplies', retailPriceDollars: 5 }] },
      ],
    });
    const out = parse(r);
    assert.ok(!r.isError, r.content[0].text);
    assert.equal(out.complete, true);
    assert.equal(out.orderId, 'o1');
    assert.equal(out.totalDollars, 450);
    assert.equal(calls[0].path, '/customer/c1');
    assert.deepEqual(calls[1], { method: 'POST', path: '/order', body: { customerId: 'c1', vehicleId: 'v1', name: 'Brakes + diag' } });
    assert.deepEqual(calls[3].body, [{ fromCannedServiceId: 'cs1' }]);
    assert.deepEqual(calls[6].body, [{ name: 'Diagnose noise' }]);
    assert.equal(calls[8].path, '/order/o1/service/s2/labor');
    assert.equal(calls[9].path, '/order/o1/service/s2/part');
    assert.equal(out.steps[1].serviceId, 's2');
  });

  it('rejects a service with neither cannedServiceId nor name before calling the API', async () => {
    mock([]);
    const r = await estimates.handlers.create_estimate({ customerId: 'c1', vehicleId: 'v1', services: [{ note: 'x' }] });
    assert.ok(r.isError);
    assert.equal(calls.length, 0);
  });

  it('stops at a failed step and reports it, keeping the order', async () => {
    mock([
      ok({ id: 'c1' }),
      ok({ id: 'o1' }),
      ok([]),
      ok([]),
      ok([]), // service list unchanged → id not found
      ok({ id: 'o1', status: 'Estimate' }),
    ]);
    const r = await estimates.handlers.create_estimate({ customerId: 'c1', vehicleId: 'v1', services: [{ cannedServiceId: 'cs1' }] });
    const out = parse(r);
    assert.ok(r.isError);
    assert.equal(out.created, true);
    assert.equal(out.complete, false);
    assert.match(out.steps[0].error, /could not be found/);
  });
});

describe('customer overrides', () => {
  it('PST-exempt customer: PST is forced off on added lines even if asked for', async () => {
    mock([ok({ id: 'o1', customerId: 'c1' }), ok({ id: 'c1', pstExempt: true }), ok({ id: 'pt1' })]);
    const r = parse(await estimates.handlers.add_part_to_service({ orderId: 'o1', serviceId: 's1', name: 'Pads', taxablePST: true, taxableGST: true }));
    assert.deepEqual(calls[2].body, { name: 'Pads', quantity: 1, taxableGST: true, taxablePST: false });
    assert.deepEqual(r.customerExemptionsApplied, ['PST exempt']);
  });

  it('customer with their own labor rate keeps it: the shop rate is not pushed', async () => {
    mock([ok({ id: 'o1', customerId: 'c1' }), ok({ id: 'c1', laborRateId: 'fleet' }), ok({ id: 'l1', name: 'Brakes' })]);
    const r = parse(await estimates.handlers.add_labor_to_service({ orderId: 'o1', serviceId: 's1', name: 'Brakes', hours: 2, rateDollars: 180 }));
    assert.equal(calls.length, 3, 'no rate update was sent');
    assert.match(r.rateNotApplied, /own labor rate/);
  });

  it('customer discount already on the estimate is reported as applied', async () => {
    mock([
      ok({ id: 'c1', discountPercent: 10 }),
      ok({ id: 'o1' }),
      ok([]), ok([]), ok([{ id: 's1' }]),
      ok({ id: 'o1', discountPercent: 10 }),
    ]);
    const out = parse(await estimates.handlers.create_estimate({ customerId: 'c1', vehicleId: 'v1', services: [{ cannedServiceId: 'cs1' }] }));
    assert.equal(out.complete, true);
    assert.equal(out.discount.applied, true);
    assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
  });

  it('missing customer discount is set on the estimate and verified', async () => {
    mock([
      ok({ id: 'c1', discountPercent: 10 }),
      ok({ id: 'o1' }),
      ok([]), ok([]), ok([{ id: 's1' }]),
      ok({ id: 'o1', discountPercent: 0 }),   // read back: not applied
      ok({}),                                  // PUT discount
      ok({ id: 'o1', discountPercent: 10 }),  // read back: applied
    ]);
    const out = parse(await estimates.handlers.create_estimate({ customerId: 'c1', vehicleId: 'v1', services: [{ cannedServiceId: 'cs1' }] }));
    const put = calls.find((c) => c.method === 'PUT');
    assert.deepEqual(put?.body, { discountPercent: 10 });
    assert.equal(out.discount.applied, true);
    assert.equal(out.complete, true);
  });

  it('discount that will not stick is flagged as an error with a warning', async () => {
    mock([
      ok({ id: 'c1', discountPercent: 10 }),
      ok({ id: 'o1' }),
      ok([]), ok([]), ok([{ id: 's1' }]),
      ok({ id: 'o1', discountPercent: 0 }),
      ok({}),
      ok({ id: 'o1', discountPercent: 0 }),
    ]);
    const r = await estimates.handlers.create_estimate({ customerId: 'c1', vehicleId: 'v1', services: [{ cannedServiceId: 'cs1' }] });
    const out = parse(r);
    assert.ok(r.isError);
    assert.equal(out.complete, false);
    assert.match(out.warning, /10% discount/);
  });

  it('tax-exempt customer with a canned service gets a reminder to check those lines', async () => {
    mock([ok({ id: 'c1', gstExempt: true }), ok({ id: 'o1' }), ok([]), ok([]), ok([{ id: 's1' }]), ok({ id: 'o1' })]);
    const out = parse(await estimates.handlers.create_estimate({ customerId: 'c1', vehicleId: 'v1', services: [{ cannedServiceId: 'cs1' }] }));
    assert.match(out.taxCheck, /tax-exempt/);
  });
});

describe('existing estimates', () => {
  afterEach(() => { globalThis.fetch = originalFetch; });
  const d = (x: unknown) => ({ body: { success: true, data: x } });

  it('editBlock allows estimates and unlocked unpaid invoices, refuses paid or locked ones', () => {
    assert.equal(estimates.editBlock({ status: 'Estimate', number: '1' }), undefined);
    assert.equal(estimates.editBlock({ status: 'Invoice', number: '2', paid: false, paidCostCents: 0, invoiceLockState: 'Unlocked' }), undefined);
    assert.match(estimates.editBlock({ status: 'Invoice', number: '3', paid: true, invoiceLockState: 'Unlocked' })!, /payments/);
    assert.match(estimates.editBlock({ status: 'Invoice', number: '4', paid: false, invoiceLockState: 'Locked' })!, /locked/);
  });

  it('find_order_by_number asks Shopmonkey with a number filter and returns services with line ids', async () => {
    mock([
      d([{ id: 'o9', number: '5458', status: 'Estimate', customerId: 'c1', vehicleId: 'v1', totalCostCents: 50000 }]),
      d([{ id: 's1', name: 'Oil change', labors: [{ id: 'l1', name: 'Labour', hours: 0.5, rateCents: 18000 }], parts: [{ id: 'p1', name: '0W-20', quantity: 4.4 }] }]),
    ]);
    const r = JSON.parse((await estimates.handlers.find_order_by_number({ number: '#5458' }) as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(calls[0].method, 'GET'); assert.equal(calls[0].path, '/order');
    assert.equal(r.found, true); assert.equal(r.orderId, 'o9'); assert.equal(r.canEdit, true);
    assert.equal(r.services[0].labor[0].id, 'l1'); assert.equal(r.services[0].parts[0].quantity, 4.4);
  });

  it('add_services_to_order refuses a paid invoice without writing anything', async () => {
    mock([d({ id: 'o1', number: '3405', status: 'Invoice', paid: true, invoiceLockState: 'Unlocked' })]);
    const res = await estimates.handlers.add_services_to_order({ orderId: 'o1', services: [{ name: 'Wipers' }] }) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /payments/);
    assert.ok(calls.every((x) => x.method === 'GET'));
  });
});

describe('delete_from_order', () => {
  afterEach(() => { globalThis.fetch = originalFetch; });
  const d = (x: unknown) => ({ body: { success: true, data: x } });

  it('removes one part line after checking it is on the service', async () => {
    mock([
      d({ id: 'o1', number: '5463', status: 'Estimate' }),
      d([{ id: 's1', name: 'Front brakes', parts: [{ id: 'p1', name: 'Pads' }], labors: [] }]),
      d({}),
      d({ id: 'o1', number: '5463', totalCostCents: 30000 }),
    ]);
    const r = JSON.parse((await estimates.handlers.delete_from_order({ orderId: 'o1', serviceId: 's1', itemType: 'part', itemId: 'p1' }) as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(r.removed, true);
    assert.match(r.what, /part line "Pads" from "Front brakes"/);
    const del = calls.find((x) => x.method === 'DELETE');
    assert.equal(del?.path, '/order/o1/service/s1/part/p1');
  });

  it('never deletes on a paid invoice', async () => {
    mock([d({ id: 'o2', number: '3405', status: 'Invoice', paid: true, invoiceLockState: 'Unlocked' })]);
    const res = await estimates.handlers.delete_from_order({ orderId: 'o2', serviceId: 's1', itemType: 'service' }) as { isError?: boolean };
    assert.equal(res.isError, true);
    assert.ok(!calls.some((x) => x.method === 'DELETE'));
  });
});
