import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { priceQuote } from '../web/quick.js';

describe('quick price', () => {
  it('prices labour by the shop rule, keeps flat hours, and adds supplies, EPA, GST and PST', () => {
    const r = priceQuote({ vehicle: '2015 Honda CR-V', jobs: [
      { name: 'Front brakes', labor: [{ name: 'Pads and rotors', bookHours: 1.2 }], parts: [{ name: 'Pads', quantity: 1, retailPriceDollars: 100 }, { name: 'Rotor', quantity: 2, retailPriceDollars: 150 }] },
      { name: 'Oil change', labor: [{ name: 'Oil change', hours: 0.5 }] },
      { name: 'BG Engine & Fuel kit', recommended: true, parts: [{ name: 'BG kit', quantity: 1, retailPriceDollars: 146 }] },
    ] }) as any;
    // 1.2 h book -> 1.5 h rounded + 0.4 overhead = 1.9 h at $180
    assert.equal(r.jobs[0].labor[0].hours, 1.9); assert.equal(r.jobs[0].labourDollars, 342); assert.equal(r.jobs[0].partsDollars, 400);
    assert.equal(r.jobs[1].total, 90);
    const base = 342 + 400 + 90, supplies = base * 0.05, epa = 400 * 0.024, taxable = base + supplies + epa;
    assert.equal(r.totals.beforeTax, base); assert.equal(r.totals.supplies, Math.round(supplies * 100) / 100);
    assert.equal(r.totals.withTax, Math.round(taxable * 1.12 * 100) / 100);
    assert.ok(r.withRecommended.withTax > r.totals.withTax, 'recommended jobs are shown separately');
  });
  it('refuses an empty price', () => {
    assert.throws(() => priceQuote({ jobs: [{ name: 'Nothing', labor: [], parts: [] }] }), /Couldn't price/);
  });
});
