import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as history from '../tools/history.js';
import * as estimates from '../tools/estimates.js';
import { shopLaborHours } from '../tools/estimates.js';

const originalFetch = globalThis.fetch;
type Mock = { status?: number; body?: unknown };
let queue: Mock[] = [];
let calls: Array<{ method: string; path: string; body?: unknown }> = [];
function mock(responses: Mock[]) {
  queue = [...responses];
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    calls.push({ method: init?.method ?? 'GET', path: url.pathname.replace(/^\/v3/, ''), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const m = queue.shift() ?? { body: { success: true, data: {} } };
    const text = JSON.stringify(m.body ?? { success: true, data: {} });
    return new Response(text, { status: m.status ?? 200, headers: { 'content-length': String(text.length) } });
  }) as typeof fetch;
}
const ok = (data: unknown, meta?: unknown): Mock => ({ body: { success: true, data, ...(meta ? { meta } : {}) } });
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key'; delete process.env.SHOPMONKEY_LOCATION_ID; });
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

describe('shop labor rule', () => {
  const cases: Array<[number, number, number]> = [
    // book, rounded, billed
    [0.3, 1, 1.4],    // minimum 1h, 1-2h tier +0.4
    [1.2, 1.5, 1.9],
    [2, 2, 2.4],
    [2.1, 2.5, 3.3],  // 2-3h tier +0.8
    [3, 3, 3.8],
    [3.2, 3.5, 4.5],  // 3-4h tier +1.0
    [4.4, 4.5, 6],    // 4-5h tier +1.5
    [5.2, 5.5, 7],    // gap 5-6 -> lower tier +1.5
    [6, 6, 8],        // 6-8h tier +2
    [8.1, 8.5, 10.5], // gap 8-9 -> lower tier +2
    [9, 9, 12],       // 9-11h tier +3
    [12, 12, 15],     // over 11 -> +3, flagged
  ];
  for (const [book, rounded, billed] of cases) {
    it(`${book}h -> ${billed}h`, () => {
      const r = shopLaborHours(book);
      assert.equal(r.rounded, rounded);
      assert.equal(r.billedHours, billed);
    });
  }
  it('flags times over 11h', () => assert.match(shopLaborHours(12).note!, /confirm/));
  it('rejects negative time', () => assert.throws(() => shopLaborHours(-1)));
});

describe('labor lines with bookHours', () => {
  it('add_labor_to_service applies the rule to bookHours', async () => {
    mock([ok({ id: 'o1', customerId: 'c1' }), ok({ id: 'c1' }), ok({ id: 'l1', name: 'Timing belt' })]);
    const r = parse(await estimates.handlers.add_labor_to_service({ orderId: 'o1', serviceId: 's1', name: 'Timing belt', bookHours: 3.2 }));
    assert.equal((calls[2].body as Record<string, unknown>).hours, 4.5);
    assert.equal(r.laborRule.billedHours, 4.5);
  });
});

describe('update_part_on_service', () => {
  it('renames the oil and sets capacity as quantity', async () => {
    mock([ok({ id: 'p1' })]);
    await estimates.handlers.update_part_on_service({ orderId: 'o1', serviceId: 's1', partId: 'p1', name: '0W-20 Full Synthetic', quantity: 4.7 });
    assert.deepEqual(calls[0], { method: 'PUT', path: '/order/o1/service/s1/part/p1', body: { name: '0W-20 Full Synthetic', quantity: 4.7 } });
  });
  it('refuses an empty change', async () => {
    mock([]);
    const r = await estimates.handlers.update_part_on_service({ orderId: 'o1', serviceId: 's1', partId: 'p1' });
    assert.ok(r.isError);
    assert.equal(calls.length, 0);
  });
});

describe('job history', () => {
  const order = { id: 'o1', number: '4041', status: 'Invoice', invoicedDate: '2026-07-13T22:00:50.061Z', generatedVehicleName: '2017 Nissan Rogue SL' };
  const brakeSvc = {
    name: 'Brake Pads R&R (Front) and 1 More', calculatedLaborCents: 25920, calculatedPartsCents: 38633, calculatedFeeCents: 0,
    labors: [{ name: 'Brake Pads R&R (Front)', hours: 1, rateCents: 18000 }, { name: 'Brake Rotor R&R (Front, Each)', hours: 0.6, rateCents: 18000 }],
    parts: [{ name: 'Disc Brake Pad Set (Front)', partNumber: 'ACT1737', quantity: 1, retailCostCents: 21998, wholesaleCostCents: 12099 }],
  };

  it('toPastJob skips declined (deferred) services and normalizes R&R', () => {
    assert.equal(history.toPastJob(order, { ...brakeSvc, deferredDate: '2026-07-13' }), undefined);
    const j = history.toPastJob(order, brakeSvc)!;
    assert.equal(j.laborHours, 1.6);
    assert.equal(j.subtotalDollars, 645.53);
    assert.ok(j.text.includes(' replace '));
  });

  it('searches by job words and vehicle, with summary stats', async () => {
    const j1 = history.toPastJob(order, brakeSvc)!;
    const j2 = history.toPastJob({ ...order, id: 'o2', number: '3000', generatedVehicleName: '2015 Honda Civic LX' }, { ...brakeSvc, labors: [{ name: 'Front brake pads replace', hours: 1.2, rateCents: 18000 }] })!;
    const oil = history.toPastJob(order, { name: '0W20 Synthetic Oil Change', labors: [{ name: 'Labor to Change Oil & Filter', hours: 1.25, rateCents: 8000 }], parts: [{ name: '0W20 Synthetic Oil', quantity: 4.6, retailCostCents: 1199, wholesaleCostCents: 460 }] })!;
    history._setHistory([j1, j2, oil]);

    const r = parse(await history.handlers.find_past_jobs({ query: 'front brake pads', make: 'Nissan', model: 'Rogue' }));
    assert.equal(r.matchLevel, 'this vehicle');
    assert.equal(r.matches, 1);
    assert.equal(r.totalMatchesAnyVehicle, 2);
    assert.equal(r.examples[0].orderNumber, '4041');

    const any = parse(await history.handlers.find_past_jobs({ query: 'front brake pads', make: 'Ford' }));
    assert.equal(any.matchLevel, 'other vehicles only');
    assert.equal(any.matches, 2);
    assert.equal(any.summary.laborHours.median, 1.4);

    const o = parse(await history.handlers.find_past_jobs({ query: 'oil change' }));
    assert.equal(o.matches, 1);
    assert.equal(o.summary.commonParts[0].quantity.median, 4.6);

    const yr = parse(await history.handlers.find_past_jobs({ query: 'front brake pads', year: 2019, make: 'Nissan', model: 'Rogue' }));
    assert.equal(yr.matchLevel, 'same make/model, other years');
  });

  it('builds past jobs from invoices and prices from all orders', async () => {
    history._setHistory([], 'empty');
    mock([
      ok([order, { ...order, id: 'o9', status: 'Estimate' }]), // pass 1, page 1
      ok([]),                                                  // pass 1 end
      ok([order, { ...order, id: 'o9', status: 'Estimate' }]), // pass 2 adds nothing -> stop
      ok([]),
      ok([brakeSvc]),                                          // GET /order/o1/service
    ]);
    await history.buildHistoryIndex();
    const s = parse(await history.handlers.job_history_status({}));
    assert.equal(s.state, 'ready');
    assert.equal(s.jobsIndexed, 1);
    assert.ok(calls.some((c) => c.path === '/order/o9/service'), 'estimates are read for supplier prices');
    assert.equal(s.jobsIndexed, 1, 'but only invoices count as past jobs');
  });

  it('does not read an order again when it has not changed since the last build', async () => {
    history._setHistory([], 'empty');
    const o1 = { ...order, updatedDate: '2026-12-01T00:00:00Z' };
    const lists = () => [ok([o1]), ok([]), ok([o1]), ok([])];
    mock([...lists(), ok([brakeSvc])]);
    await history.buildHistoryIndex();
    assert.ok(calls.some((c) => c.path === '/order/o1/service'));
    mock(lists());
    await history.buildHistoryIndex();
    assert.ok(!calls.some((c) => c.path === '/order/o1/service'), 'unchanged order served from cache');
    assert.equal(parse(await history.handlers.job_history_status({})).jobsIndexed, 1);
  });
});

describe('fetchAllOrders', () => {
  it('keeps paging past short pages and repeats passes until no new orders appear (unstable API ordering)', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `o${i}`);
    // Simulate Shopmonkey: each page call returns a shuffled window, pages overlap, some pages short.
    let call = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const skip = Number(url.searchParams.get('skip'));
      call++;
      const shift = (call * 37) % 60;
      const start = Math.max(0, skip - shift);
      const page = skip >= 250 ? [] : ids.slice(start, start + (call % 3 === 0 ? 97 : 100)).map((id) => ({ id, status: 'Invoice' }));
      const text = JSON.stringify({ success: true, data: page });
      return new Response(text, { status: 200, headers: { 'content-length': String(text.length) } });
    }) as typeof fetch;
    const { orders, passes } = await history.fetchAllOrders();
    assert.equal(orders.length, 250, `found ${orders.length} of 250 after ${passes} passes`);
    assert.ok(passes >= 2);
  });

  it('fetches known orders the scan skipped, forgets deleted ones, and counts the gaps', async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const id = String(input).split('/').pop()!; asked.push(id);
      if (id === 'busy') return new Response(JSON.stringify({ success: false, message: 'No access' }), { status: 403 });
      const text = JSON.stringify(id === 'gone' ? { success: false, message: 'Order not found' } : { success: true, data: { id, status: 'Invoice' } });
      return new Response(text, { status: id === 'gone' ? 404 : 200, headers: { 'content-length': String(text.length) } });
    }) as typeof fetch;
    const old = { id: 'old', status: 'Invoice', paid: true, invoicedDate: '2026-01-05T00:00:00Z' };
    const known = new Map<string, { o?: Record<string, unknown> }>([['s1', {}], ['gone', {}], ['busy', {}], ['late', { o: { ...old, id: 'late', paid: false } }], ['old', { o: old }]]);
    const r = await history.recoverMissed(known, [{ id: 's1' }]);
    assert.deepEqual(asked.sort(), ['busy', 'gone', 'late']); assert.deepEqual(r.orders.map((o) => o.id).sort(), ['late', 'old']); assert.deepEqual(r.unread, ['busy']);
    assert.equal(history.numberGaps([10, 11, 14, 14, 15, 900].map((n) => ({ number: String(n) }))), 2);
  });

  it('stops at the reported total', async () => {
    mock([ok([{ id: 'a' }, { id: 'b' }], undefined)]);
    queue = [{ body: { success: true, data: [{ id: 'a' }, { id: 'b' }], meta: { total: 2 } } }];
    const { orders, passes } = await history.fetchAllOrders();
    assert.equal(orders.length, 2);
    assert.equal(passes, 1);
    assert.equal(calls.length, 1);
  });
});
