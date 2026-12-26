import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as history from '../tools/history.js';
import { tireSize } from '../tools/history.js';

const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

const order = (n: string, date: string, status = 'Invoice', vehicle = '2017 Nissan Rogue SV') => ({ id: 'o' + n, number: n, status, invoicedDate: status === 'Invoice' ? date : null, updatedDate: date, generatedVehicleName: vehicle });

describe('tire sizes', () => {
  it('normalizes the common ways sizes are written', () => {
    for (const s of ['235/40/19', '235/40R19', '235 40 19', '235/40ZR19', 'I-Link All Season 235/40/19', 'LT235/40R19']) assert.equal(tireSize(s), '235/40R19', s);
    assert.equal(tireSize('Oil filter'), undefined);
  });
});

describe('supplier price memory', () => {
  const lines = [
    ...history.toPriceLines(order('5342', '2026-12-10'), { parts: [{ name: 'Disc Brake Pad Set (Front)', partNumber: 'ACT1737', quantity: 1, retailCostCents: 11011, wholesaleCostCents: 6056, vendor: { name: 'West Can Auto Parts' } }] }),
    ...history.toPriceLines(order('4041', '2026-07-13'), { parts: [{ name: 'Disc Brake Pad Set (Front)', partNumber: 'ACT1737', quantity: 1, retailCostCents: 21998, wholesaleCostCents: 12099, vendor: { name: 'West Can Auto Parts' } }] }),
    ...history.toPriceLines(order('4100', '2026-08-01'), { parts: [{ name: 'Disc Brake Pad Set (Front)', partNumber: 'ACT1737', quantity: 1, retailCostCents: 9999, wholesaleCostCents: 5500, vendor: { name: 'Worldpac (BC Richmond)' } }] }),
    ...history.toPriceLines(order('5300', '2026-11-20', 'Estimate', '2021 Tesla Model 3'), { tires: [{ name: 'Linglong Grip Master 235/40/19', size: '235/40R19', quantity: 4, retailCostCents: 17999, wholesaleCostCents: 9900 }] }),
    ...history.toPriceLines(order('5200', '2026-10-02', 'Estimate', '2021 Tesla Model 3'), { tires: [{ name: 'I-Link All Season 235/40/19', size: '255/45R19', quantity: 4, retailCostCents: 14000, wholesaleCostCents: 8000 }] }),
    ...history.toPriceLines(order('5201', '2026-10-03'), { tires: [{ name: 'Arisun ZP01 225/65R17', size: '225/65R17', quantity: 4, retailCostCents: 13000, wholesaleCostCents: 7200 }] }),
  ];

  it('includes estimates and repair orders, and skips lines with no price', () => {
    assert.equal(lines.length, 6);
    assert.equal(history.toPriceLines(order('1', '2026-01-01'), { parts: [{ name: 'Free thing' }] }).length, 0);
  });

  it('finds a part by number, grouped per supplier, newest cost first', async () => {
    history._setHistory([], 'ready', lines);
    const r = parse(await history.handlers.find_part_prices({ query: 'ACT1737' }));
    assert.equal(r.matches, 2, 'West Can and Worldpac');
    const west = r.results.find((x: { supplier: string }) => x.supplier.startsWith('West Can'));
    assert.equal(west.latestCostDollars, 60.56, 'newest West Can cost wins');
    assert.equal(west.lastOrder, '5342');
    assert.equal(west.timesSeen, 2);
    assert.deepEqual(west.costRangeDollars, { min: 60.56, max: 120.99 });
  });

  it('finds tires by size in any format, and by brand', async () => {
    history._setHistory([], 'ready', lines);
    const bySize = parse(await history.handlers.find_part_prices({ query: '235/40/19' }));
    assert.equal(bySize.tireSize, '235/40R19');
    assert.ok(bySize.results.some((x: { item: string }) => /Linglong/.test(x.item)));
    assert.ok(bySize.results.some((x: { item: string }) => /I-Link/.test(x.item)), 'matched on the size in the name too');
    const brand = parse(await history.handlers.find_part_prices({ query: '235/40R19 Linglong' }));
    assert.equal(brand.matches, 1);
    assert.equal(brand.results[0].latestCostDollars, 99);
    const arisun = parse(await history.handlers.find_part_prices({ query: 'Arisun', kind: 'tire' }));
    assert.equal(arisun.results[0].size, '225/65R17');
  });

  it('filters by supplier and by description words', async () => {
    history._setHistory([], 'ready', lines);
    const wp = parse(await history.handlers.find_part_prices({ query: 'front brake pads', supplier: 'worldpac' }));
    assert.equal(wp.matches, 1);
    assert.equal(wp.results[0].latestCostDollars, 55);
  });
});
