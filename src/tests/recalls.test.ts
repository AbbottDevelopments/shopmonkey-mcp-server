import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { recallsFor, _clearRecalls } from '../tech/recalls.js';

describe('safety recalls (NHTSA)', () => {
  beforeEach(() => _clearRecalls());
  it('reads recalls, puts do-not-drive ones first, and trims the trim off the model when needed', async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = new URL(String(input)); asked.push(u.searchParams.get('model') ?? '');
      if (u.searchParams.get('model') !== 'Santa Fe') return new Response(JSON.stringify({ Count: 0, results: [] }));
      return new Response(JSON.stringify({ Count: 2, results: [
        { NHTSACampaignNumber: '20V001000', Component: 'Electrical', Summary: 'Short', Consequence: 'Fire', Remedy: 'Replace fuse', parkIt: false, parkOutSide: false },
        { NHTSACampaignNumber: '21V002000', Component: 'ABS module', Summary: 'May catch fire', Consequence: 'Fire', Remedy: 'Replace module', parkIt: false, parkOutSide: true },
      ] }));
    }) as typeof fetch;
    const r = await recallsFor(2018, 'Hyundai', 'Santa Fe XL Base');
    assert.deepEqual(asked, ['Santa Fe XL Base', 'Santa Fe XL', 'Santa Fe']);
    assert.equal(r.length, 2); assert.equal(r[0].campaign, '21V002000'); assert.equal(r[0].parkOutside, true);
    await recallsFor(2018, 'Hyundai', 'Santa Fe XL Base'); assert.equal(asked.length, 3, 'cached');
  });
  it('returns nothing without a year, make and model', async () => {
    assert.deepEqual(await recallsFor(0, 'Honda', 'Civic'), []);
    assert.deepEqual(await recallsFor(2015, '', 'Civic'), []);
  });
});
