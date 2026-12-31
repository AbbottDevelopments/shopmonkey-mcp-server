import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { weekStart, recentJobs, searchJobs, _resetRecent } from '../tech/recent.js';
import { _setOrderList } from '../tools/history.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });
function offline() { process.env.SHOPMONKEY_API_KEY = 'k'; globalThis.fetch = (async () => new Response(JSON.stringify({ success: true, data: [] }))) as typeof fetch; _resetRecent(); }

describe('tech tool history and search', () => {
  it('weeks start on Monday in Vancouver time', () => {
    const thu = new Date('2026-12-24T20:00:00Z'); // Thursday 1 pm in Vancouver (BC is on year-round UTC-7)
    assert.equal(new Date(weekStart(thu, 0)).toISOString(), '2026-12-21T07:00:00.000Z');
    assert.equal(new Date(weekStart(thu, 1)).toISOString(), '2026-12-14T07:00:00.000Z');
    assert.equal(new Date(weekStart(new Date('2026-07-15T19:00:00Z'), 0)).toISOString(), '2026-07-13T07:00:00.000Z', 'summer time');
  });

  it('lists this week and last week, and finds jobs by customer or vehicle', async () => {
    offline();
    _setOrderList([
      { id: 'a', number: '5470', status: 'Estimate', customer: 'Bobby D', vehicle: '2013 Honda CR-V', created: '2026-12-22T18:00:00Z', updated: '2026-12-23T18:00:00Z', hours: 2 },
      { id: 'b', number: '5401', status: 'Invoice', customer: 'Jane Smith', vehicle: '2017 Nissan Rogue', created: '2026-12-15T18:00:00Z', updated: '2026-12-16T18:00:00Z', hours: 1 },
      { id: 'c', number: '5300', status: 'Invoice', customer: 'Old Job', vehicle: '2010 Ford F-150', created: '2026-11-01T18:00:00Z', updated: '2026-11-02T18:00:00Z', hours: 1 },
      { id: 'd', number: '5471', status: 'Estimate', customer: 'Gone', vehicle: 'x', created: '2026-12-22T18:00:00Z', updated: '2026-12-22T18:00:00Z', hours: 0, deleted: true },
    ]);
    const now = new Date('2026-12-24T20:00:00Z');
    assert.deepEqual(((await recentJobs(0, now)).jobs as Array<{ id: string }>).map((j) => j.id), ['a']);
    assert.deepEqual(((await recentJobs(1, now)).jobs as Array<{ id: string }>).map((j) => j.id), ['b']);
    assert.deepEqual(((await searchJobs('bobby crv')).jobs as Array<{ id: string }>).map((j) => j.id), ['a'], '"crv" finds "CR-V"');
    assert.equal(((await searchJobs('bobby rogue')).jobs as unknown[]).length, 0, 'every word must match');
    assert.deepEqual(((await searchJobs('bobby honda')).jobs as Array<{ id: string }>).map((j) => j.id), ['a']);
    assert.deepEqual(((await searchJobs('rogue')).jobs as Array<{ id: string }>).map((j) => j.id), ['b']);
  });

  it('finds today\'s cars with a date filter (Shopmonkey\'s plain paging skips orders), and takes initials', async () => {
    process.env.SHOPMONKEY_API_KEY = 'k'; _resetRecent(); _setOrderList([]); // the 6-hourly scan hasn't run yet
    const day = 86400_000, now = Date.now();
    const order = (n: number) => ({ id: `o${n}`, number: String(5000 + n), status: 'Estimate', generatedCustomerName: n === 264 ? 'Bobby D' : `Customer ${n}`, generatedVehicleName: n === 264 ? '2007 Toyota Yaris' : '2015 Ford Focus',
      createdDate: new Date(now - (n % 50) * day).toISOString(), updatedDate: new Date(now - (n % 50) * day - n * 1000).toISOString() });
    const all = Array.from({ length: 415 }, (_, i) => order(i));
    let calls = 0;
    globalThis.fetch = (async (u: string | URL) => { calls++; const q = new URL(String(u)).searchParams;
      const w = q.get('where') ? JSON.parse(q.get('where')!) : undefined, limit = Number(q.get('limit'));
      const hit = w ? all.filter((o) => o.updatedDate >= w.updatedDate.gte && o.updatedDate < w.updatedDate.lt) : all;
      return new Response(JSON.stringify({ success: true, data: hit.slice(0, limit) })); }) as typeof fetch;
    assert.deepEqual(((await searchJobs('Bobby D yaris')).jobs as Array<{ number: string }>).map((j) => j.number), ['5264']);
    const first = calls;
    assert.ok(first >= 4 && first < 40, `a handful of filtered requests (${first})`);
    assert.equal(((await searchJobs('Bobby X yaris')).jobs as unknown[]).length, 0, 'an initial must start a word');
    assert.equal(calls, first, 'then answers from the cache');
  });

  it('falls back to plain pages when Shopmonkey ignores the filter', async () => {
    process.env.SHOPMONKEY_API_KEY = 'k'; _resetRecent(); _setOrderList([]);
    const all = Array.from({ length: 150 }, (_, i) => ({ id: `p${i}`, number: String(7000 + i), status: 'Estimate', generatedCustomerName: i === 120 ? 'Bobby D' : 'X', generatedVehicleName: 'Car', createdDate: '2020-01-01T00:00:00Z', updatedDate: '2020-01-02T00:00:00Z' }));
    globalThis.fetch = (async (u: string | URL) => { const q = new URL(String(u)).searchParams; const skip = Number(q.get('skip') ?? 0);
      return new Response(JSON.stringify({ success: true, data: all.slice(skip, skip + Number(q.get('limit'))) })); }) as typeof fetch;
    assert.deepEqual(((await searchJobs('bobby')).jobs as Array<{ number: string }>).map((j) => j.number), ['7120']);
  });
});
