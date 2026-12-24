import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as library from '../tools/library.js';
import * as labordata from '../tools/labordata.js';
import * as estimates from '../tools/estimates.js';
import * as history from '../tools/history.js';

const originalFetch = globalThis.fetch;
type Mock = { status?: number; body?: unknown };
let queue: Mock[] = [];
let calls: Array<{ method: string; url: URL; headers?: Record<string, string>; body?: unknown }> = [];
function mock(responses: Mock[]) {
  queue = [...responses];
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    calls.push({ method: init?.method ?? 'GET', url, headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const m = queue.shift() ?? { body: { success: true, data: {} } };
    const text = JSON.stringify(m.body ?? { success: true, data: {} });
    return new Response(text, { status: m.status ?? 200, headers: { 'content-length': String(text.length) } });
  }) as typeof fetch;
}
const ok = (data: unknown): Mock => ({ body: { success: true, data } });
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

let dir: string;
beforeEach(() => {
  process.env.SHOPMONKEY_API_KEY = 'test-key';
  dir = mkdtempSync(path.join(tmpdir(), 'smlib-'));
  process.env.DATA_DIR = dir;
  library._resetLibrary([]);
});
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; delete process.env.DATA_DIR; delete process.env.OLP_API_KEY; });

const order = { id: 'o1', number: '5190', generatedCustomerName: 'John Smith', generatedVehicleName: '2017 Toyota RAV4 LE', totalCostCents: 45000 };
const svcs = [{ name: 'Front brake pads', recommended: false, labors: [{ hours: 1.9 }], calculatedLaborCents: 34200, calculatedPartsCents: 9000 }, { name: 'Brake fluid flush', recommended: true, labors: [{ hours: 1.4 }] }];

describe('estimate library', () => {
  it('logs an estimate from Shopmonkey and saves it to DATA_DIR', async () => {
    mock([ok(order), ok(svcs)]);
    const r = parse(await library.handlers.log_estimate({ orderId: 'o1', request: 'front brakes', summary: 'From invoice 4041' }));
    assert.equal(r.entry.orderNumber, '5190');
    assert.equal(r.entry.services.length, 2);
    assert.equal(r.entry.services[1].recommended, true);
    assert.equal(r.storage, undefined, 'persistent when DATA_DIR is set');
    const saved = JSON.parse(readFileSync(path.join(dir, 'estimate-library.json'), 'utf8'));
    assert.equal(saved.entries[0].request, 'front brakes');
  });

  it('rates by estimate number, lists unrated, and feeds lessons back', async () => {
    mock([ok(order), ok(svcs), ok({ ...order, id: 'o2', number: '5191', generatedVehicleName: '2015 Honda Civic' }), ok([{ name: 'Oil change' }])]);
    await library.handlers.log_estimate({ orderId: 'o1', request: 'front brake pads' });
    await library.handlers.log_estimate({ orderId: 'o2', request: 'oil change' });

    const rated = parse(await library.handlers.rate_estimate({ orderNumber: '5190', rating: 3, feedback: 'labor too low', changes: 'Brakes on RAV4: use 2.0h minimum, always quote rotors' }));
    assert.equal(rated.entry.rating, 3);

    const unrated = parse(await library.handlers.list_estimates({ unratedOnly: true }));
    assert.equal(unrated.estimates.length, 1);
    assert.equal(unrated.estimates[0].orderNumber, '5191');
    assert.equal(parse(await library.handlers.list_estimates({})).averageRating, 3);

    const fb = parse(await library.handlers.get_estimate_feedback({ job: 'front brakes', make: 'Toyota', model: 'RAV4' }));
    assert.equal(fb.similarJobs[0].orderNumber, '5190');
    assert.equal(fb.sameVehicle.length, 1);
    assert.match(fb.recentLessons[0].changes, /rotors/);
  });

  it('rejects ratings outside 1-5', async () => {
    const r = await library.handlers.rate_estimate({ orderNumber: '1', rating: 6 });
    assert.ok(r.isError);
  });
});

describe('Open Labor Project', () => {
  it('says it is not configured without a key', async () => {
    const r = parse(await labordata.handlers.lookup_labor_times({ year: 2017, make: 'Toyota', model: 'RAV4', job: 'brake pads' }));
    assert.equal(r.configured, false);
  });

  it('calls labor-times with slugs and the key, flattening engines', async () => {
    process.env.OLP_API_KEY = 'olp_test';
    mock([{ body: { data: { make: 'Toyota', model: 'RAV4', engines: [{ engine: '2.5L I4', laborTimes: [{ job: 'Brake Pads - Front', hours: 1.1, lowRange: 0.9, highRange: 1.3, confidence: 'high' }] }] }, meta: { count: 1 } } }]);
    const r = parse(await labordata.handlers.lookup_labor_times({ year: 2017, make: 'Toyota', model: 'RAV 4', job: 'Brake pads front' }));
    const u = calls[0].url;
    assert.equal(u.pathname, '/api/v1/labor-times');
    assert.equal(u.searchParams.get('make'), 'toyota');
    assert.equal(u.searchParams.get('model'), 'rav-4');
    assert.equal(u.searchParams.get('job'), 'brake-pads-front');
    assert.equal(calls[0].headers?.['x-api-key'], 'olp_test');
    assert.equal(r.laborTimes[0].hours, 1.1);
    assert.equal(r.laborTimes[0].engine, '2.5L I4');
  });

  it('a partial job match returns candidates only, never a usable time', async () => {
    process.env.OLP_API_KEY = 'olp_test';
    labordata._clearOlpCache();
    mock([{ body: { data: { laborTimes: [{ job: 'Overdrive Solenoid', jobSlug: 'overdrive-solenoid', hours: 1.2 }, { job: 'VVT Solenoid', jobSlug: 'vvt-solenoid', hours: 0.8 }] }, meta: { jobMatch: 'partial' } } }]);
    const r = parse(await labordata.handlers.lookup_labor_times({ year: 2013, make: 'Honda', model: 'CR-V', job: 'VTC solenoid' }));
    assert.equal(r.jobMatch, 'partial');
    assert.equal(r.usable, false);
    assert.equal(r.laborTimes, undefined);
    assert.deepEqual(r.closestJobs.map((x: { jobSlug: string }) => x.jobSlug), ['overdrive-solenoid', 'vvt-solenoid']);
  });

  it('keeps the jobSlug of an exact match and sends it next time; sends the VIN instead of the engine', async () => {
    process.env.OLP_API_KEY = 'olp_test';
    labordata._clearOlpCache();
    mock([{ body: { data: { laborTimes: [{ job: 'CV Axle - Front', jobSlug: 'cv-axle-front', hours: 1.5 }] }, meta: { jobMatch: 'exact' } } }]);
    await labordata.handlers.lookup_labor_times({ year: 2017, make: 'Nissan', model: 'Rogue', job: 'front cv axle' });
    mock([{ body: { data: { laborTimes: [{ job: 'CV Axle - Front', jobSlug: 'cv-axle-front', hours: 1.5 }] } } }]);
    const r = parse(await labordata.handlers.lookup_labor_times({ year: 2017, make: 'Nissan', model: 'Rogue', job: 'front cv axle', vin: '5N1AT2MV0HC123456', engine: '2.5L' }));
    const u = calls[0].url;
    assert.equal(u.searchParams.get('job'), 'cv-axle-front');
    assert.equal(u.searchParams.get('vin'), '5N1AT2MV0HC123456');
    assert.equal(u.searchParams.get('engine'), null);
    assert.equal(r.usable, true);
  });

  it('identical lookups at the same moment go out once', async () => {
    process.env.OLP_API_KEY = 'olp_test';
    labordata._clearOlpCache();
    mock([{ body: { data: { oil: { capacity: 7.6 } } } }]);
    const args = { year: 2006, make: 'Ford', model: 'F-350', engine: '6.0L V8' };
    await Promise.all([labordata.handlers.lookup_fluid_specs(args), labordata.handlers.lookup_fluid_specs(args)]);
    assert.equal(calls.length, 1);
  });
});

describe('estimate builder extras', () => {
  it('marks add-on services recommended, flags estimated part prices, and logs to the library', async () => {
    mock([
      ok({ id: 'c1' }),                       // customer
      ok({ id: 'o1', number: '5190' }),       // POST order
      ok([]), ok({}), ok([{ id: 's1' }]),     // main job
      ok({ id: 'pt1' }),                      // part
      ok([{ id: 's1' }]), ok({}), ok([{ id: 's1' }, { id: 's2' }]), // add-on job
      ok({}),                                 // PUT recommended
      ok({ ...order }),                       // GET order (final)
      ok(order), ok(svcs),                    // library log
    ]);
    const r = await estimates.handlers.create_estimate({
      customerId: 'c1', vehicleId: 'v1', request: 'front brakes', summary: 'test',
      services: [
        { name: 'Front brakes', parts: [{ name: 'Pads', retailPriceDollars: 90, priceEstimated: true }] },
        { name: 'Brake fluid flush', recommended: true },
      ],
    });
    const out = parse(r);
    assert.ok(!r.isError, r.content[0].text);
    const part = calls.find((c) => c.url.pathname.endsWith('/part'))!;
    assert.match(String((part.body as Record<string, unknown>).note), /verify when ordering/);
    const rec = calls.find((c) => c.method === 'PUT' && c.url.pathname === '/v3/order/o1/service/s2');
    assert.deepEqual(rec?.body, { recommended: true, hidden: false });
    assert.equal(out.library.logged, true);
    assert.equal((await library.loadLibrary())[0].request, 'front brakes');
  });
});

describe('often done together', () => {
  it('lists jobs from the same invoices as add-on ideas', async () => {
    const o = (id: string) => ({ id, number: id, status: 'Invoice', invoicedDate: '2026-01-01', generatedVehicleName: '2017 Toyota RAV4' });
    const pads = (id: string) => history.toPastJob(o(id), { name: 'Front brake pads', labors: [{ name: 'Front brake pads', hours: 1.5 }] })!;
    const flush = (id: string) => history.toPastJob(o(id), { name: 'Brake fluid flush', labors: [{ name: 'Flush', hours: 1 }], calculatedLaborCents: 18000 })!;
    history._setHistory([pads('a'), flush('a'), pads('b'), flush('b'), pads('c')]);
    const r = parse(await history.handlers.find_past_jobs({ query: 'front brake pads' }));
    assert.equal(r.oftenDoneWith[0].job, 'Brake fluid flush');
    assert.equal(r.oftenDoneWith[0].onSameInvoice, 2);
    assert.equal(r.oftenDoneWith[0].ofInvoices, 3);
  });
});

describe('learning', () => {
  it('diffEstimate describes what the shop changed', () => {
    const d = library.diffEstimate(
      [{ name: 'Front brake pads', laborHours: 1.9, subtotalDollars: 432 }, { name: 'Brake fluid flush', recommended: true, laborHours: 1.4, subtotalDollars: 252 }],
      [{ name: 'Front brake pads', laborHours: 2.5, subtotalDollars: 540 }, { name: 'Wiper blades', subtotalDollars: 45 }],
    );
    assert.deepEqual(d, [
      'changed "Front brake pads" labour from 1.9 h to 2.5 h',
      'changed "Front brake pads" price from $432.00 to $540.00',
      'removed "Brake fluid flush" (a recommended add-on)',
      'added "Wiper blades" ($45.00)',
    ]);
  });

  it('splitVehicle finds make and model', () => {
    assert.deepEqual(library.splitVehicle('2017 Toyota RAV4 LE'), { make: 'toyota', model: 'rav4' });
    assert.deepEqual(library.splitVehicle('2019 Land Rover Discovery'), { make: 'land rover', model: 'discovery' });
  });

  it('reviewEstimates turns shop edits into lessons once, and feedback returns them', async () => {
    const created = new Date(Date.now() - 3 * 3600e3).toISOString();
    library._resetLibrary([{ orderId: 'o1', orderNumber: '5190', createdAt: created, updatedAt: created, vehicle: '2017 Toyota RAV4 LE',
      services: [{ name: 'Front brake pads', laborHours: 1.9, subtotalDollars: 432 }] }]);
    mock([ok({ id: 'o1', status: 'Estimate' }), ok([{ name: 'Front brake pads', labors: [{ hours: 2.5 }], calculatedLaborCents: 54000 }])]);
    const r = await library.reviewEstimates();
    assert.deepEqual(r, { checked: 1, newLessons: 2 });
    // Checked again within 5 hours: skipped.
    assert.deepEqual(await library.reviewEstimates(), { checked: 0, newLessons: 0 });
    const fb = parse(await library.handlers.get_estimate_feedback({ job: 'front brake pads', make: 'Toyota', model: 'RAV4' }) as never);
    assert.equal(fb.learned.length, 2);
    assert.ok(fb.learned.some((l: { text: string }) => /the shop changed "Front brake pads" labour from 1.9 h to 2.5 h/.test(l.text)));
    // Other makes don't get Toyota lessons.
    const other = parse(await library.handlers.get_estimate_feedback({ job: 'front brake pads', make: 'Honda', model: 'Civic' }) as never);
    assert.equal(other.learned.length, 0);
    const saved = JSON.parse(readFileSync(path.join(dir, 'estimate-library.json'), 'utf8'));
    assert.equal(saved.lessons.length, 2);
    assert.equal(saved.entries[0].review.outcome, 'changed');
  });

  it('save_lesson stores advisor rules, deduplicated, and they come first', async () => {
    await library.handlers.save_lesson({ text: 'Quote BMW alignments at $220', job: 'alignment', make: 'BMW' });
    await library.handlers.save_lesson({ text: 'Quote BMW alignments at $220', job: 'alignment', make: 'BMW' });
    await library.handlers.save_lesson({ text: 'Keep the plan to 6 bullets' });
    const fb = parse(await library.handlers.get_estimate_feedback({ job: 'wheel alignment', make: 'BMW', model: 'X5' }) as never);
    assert.deepEqual(fb.learned.map((l: { text: string }) => l.text), ['Quote BMW alignments at $220', 'Keep the plan to 6 bullets']);
  });
});
