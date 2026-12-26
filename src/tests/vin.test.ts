import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cleanVin, vinCheckOk, decodeVin } from '../tools/vin.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe('VIN', () => {
  it('checks the check digit and cleans common misreads', () => {
    assert.equal(vinCheckOk('1HGCM82633A004352'), true);
    assert.equal(vinCheckOk('1HGCM82643A004352'), false);
    assert.equal(cleanVin(' 1hgcm8263 3a0o4352 '), '1HGCM82633A004352');
  });

  it('decodes year, make, model and engine from NHTSA', async () => {
    let url = '';
    globalThis.fetch = (async (input: string | URL | Request) => {
      url = String(input);
      return new Response(JSON.stringify({ Results: [{ ModelYear: '2003', Make: 'HONDA', Model: 'Accord', Trim: 'EX', DisplacementL: '3.0', EngineCylinders: '6', EngineConfiguration: 'V-Shaped', FuelTypePrimary: 'Gasoline', DriveType: 'FWD', BodyClass: 'Coupe' }] }));
    }) as typeof fetch;
    const d = await decodeVin('1HGCM82633A004352');
    assert.match(url, /DecodeVinValuesExtended\/1HGCM82633A004352/);
    assert.equal(d.year, 2003); assert.equal(d.make, 'Honda'); assert.equal(d.model, 'Accord');
    assert.equal(d.engine, '3.0L V6'); assert.equal(d.checkDigitOk, true); assert.equal(d.valid, true);
  });

  it('rejects anything that is not 17 characters without calling out', async () => {
    let called = false;
    globalThis.fetch = (async () => { called = true; return new Response('{}'); }) as typeof fetch;
    const d = await decodeVin('ABC123');
    assert.equal(d.valid, false); assert.equal(called, false);
  });
});
