import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseDash } from '../tech/dash.js';

describe('dash photo reading', () => {
  it('takes the odometer, unit and lit warning lights from the reply', () => {
    const r = parseDash('Here you go: {"odometer": "184,213", "unit": "KM", "lights": ["Check engine", " Tire pressure (TPMS) "], "unsure": ""}');
    assert.deepEqual(r, { odometer: 184213, unit: 'km', lights: ['Check engine', 'Tire pressure (TPMS)'], unsure: undefined });
  });
  it('gives no mileage when nothing sensible was read', () => {
    assert.equal(parseDash('{"odometer": null, "unit": null, "lights": []}').odometer, null);
    assert.equal(parseDash('{"odometer": 0}').odometer, null);
    assert.equal(parseDash('not json').odometer, null);
    assert.equal(parseDash('{"odometer": 98000, "unit": "miles"}').unit, 'mi');
  });
});
