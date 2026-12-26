import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as onboarding from '../tools/onboarding.js';
import * as vehicles from '../tools/vehicles.js';
import { normalizePhone } from '../tools/customers.js';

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
const ok = (data: unknown): Mock => ({ body: { success: true, data } });
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key'; delete process.env.SHOPMONKEY_LOCATION_ID; });
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

describe('normalizePhone', () => {
  it('formats North American numbers as +1', () => {
    assert.equal(normalizePhone('604-555-1234'), '+16045551234');
    assert.equal(normalizePhone('1 (604) 555 1234'), '+16045551234');
    assert.equal(normalizePhone('+16045551234'), '+16045551234');
    assert.equal(normalizePhone(''), undefined);
  });
});

describe('create_vehicle', () => {
  it('adds the required size, normalizes plate/VIN/colour, defaults plate country to CA, and links the owner', async () => {
    mock([ok({ id: 'v1' }), ok([]), ok({ id: 'v1' })]);
    const out = parse(await vehicles.handlers.create_vehicle({ customerId: 'c1', year: '2019', make: 'Ford', model: 'F-150', licensePlate: 'ab1 23c', licensePlateState: 'BC', vin: '1ftew1e5 xkfa00001', color: 'grey' }));
    assert.deepEqual(calls[0].body, {
      customerId: 'c1', year: 2019, make: 'Ford', model: 'F-150', vin: '1FTEW1E5XKFA00001', licensePlate: 'AB123C',
      color: 'Gray', licensePlateState: 'BC', size: 'LightDuty', licensePlateCountry: 'CA',
    });
    assert.equal(calls[1].path, '/vehicle/v1/owners');
    assert.deepEqual(calls[2], { method: 'PUT', path: '/vehicle/v1/owner', body: { customerId: 'c1' } });
    assert.equal(out.ownerLinked, true);
  });

  it('does not re-link when the customer is already an owner, and drops unknown colours', async () => {
    mock([ok({ id: 'v1' }), ok([{ customerId: 'c1' }])]);
    await vehicles.handlers.create_vehicle({ customerId: 'c1', make: 'Honda', model: 'Civic', color: 'Midnight Teal' });
    assert.equal(calls.length, 2);
    assert.equal((calls[0].body as Record<string, unknown>).color, undefined);
  });
});

describe('add_new_customer', () => {
  it('stops and returns matches when the phone already exists', async () => {
    mock([ok([{ id: 'c9', firstName: 'Sam', lastName: 'Lee', phoneNumbers: [{ number: '+16045551234' }] }]), ok([])]);
    const out = parse(await onboarding.handlers.add_new_customer({ firstName: 'Sam', lastName: 'Lee', phone: '604 555 1234', email: 'sam@example.com' }));
    assert.equal(out.created, false);
    assert.equal(out.possibleMatches[0].id, 'c9');
    assert.ok(!calls.some((c) => c.method === 'POST' && c.path === '/customer'), 'no customer created');
  });

  it('creates the customer and vehicle when there is no match', async () => {
    mock([
      ok([]), ok([]),            // phone search: normalized, then raw text
      ok([]),                    // email search
      ok({ id: 'c1', firstName: 'Sam', lastName: 'Lee' }),
      ok({ id: 'v1' }), ok([]), ok({ id: 'v1' }),
    ]);
    const r = await onboarding.handlers.add_new_customer({
      firstName: 'Sam', lastName: 'Lee', phone: '604-555-1234', email: 'Sam@Example.com',
      vehicle: { year: 2019, make: 'Ford', model: 'F-150', licensePlate: 'AB123C', licensePlateState: 'BC' },
    });
    const out = parse(r);
    assert.ok(!r.isError, r.content[0].text);
    assert.equal(out.created, true);
    const custPost = calls.find((c) => c.method === 'POST' && c.path === '/customer')!;
    assert.deepEqual(custPost.body, {
      firstName: 'Sam', lastName: 'Lee', customerType: 'Customer',
      phoneNumbers: [{ number: '+16045551234', primary: true, type: 'Mobile' }],
      emails: [{ email: 'sam@example.com', primary: true }],
    });
    const vehPost = calls.find((c) => c.method === 'POST' && c.path === '/vehicle')!;
    assert.equal((vehPost.body as Record<string, unknown>).customerId, 'c1');
    assert.equal(out.vehicle.ownerLinked, true);
  });

  it('saves a plate + year/make/model vehicle with no VIN', async () => {
    mock([ok({ id: 'c1' }), ok({ id: 'v1' }), ok([]), ok({ id: 'v1' })]);
    const r = await onboarding.handlers.add_new_customer({ firstName: 'A', lastName: 'B', allowDuplicate: true, vehicle: { year: 2017, make: 'Toyota', model: 'RAV4', licensePlate: 'ab123c', licensePlateState: 'BC' } });
    assert.ok(!r.isError, r.content[0].text);
    const veh = calls.find((c) => c.method === 'POST' && c.path === '/vehicle')!.body as Record<string, unknown>;
    assert.equal(veh.vin, undefined);
    assert.equal(veh.licensePlate, 'AB123C');
    assert.equal(veh.licensePlateState, 'BC');
    assert.equal(veh.year, 2017);
  });

  it('allowDuplicate skips the check', async () => {
    mock([ok({ id: 'c2' })]);
    const out = parse(await onboarding.handlers.add_new_customer({ firstName: 'Sam', lastName: 'Lee', phone: '6045551234', allowDuplicate: true }));
    assert.equal(out.created, true);
    assert.equal(calls.length, 1);
  });

  it('rejects a plate-only vehicle before touching Shopmonkey', async () => {
    mock([]);
    const r = await onboarding.handlers.add_new_customer({ firstName: 'A', lastName: 'B', vehicle: { licensePlate: 'AB123C' } });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /licence plate/);
    assert.equal(calls.length, 0);
  });

  it('rejects a bad email before touching Shopmonkey', async () => {
    mock([]);
    const r = await onboarding.handlers.add_new_customer({ firstName: 'A', lastName: 'B', email: 'not-an-email' });
    assert.ok(r.isError);
    assert.equal(calls.length, 0);
  });

  it('keeps the customer and warns when the vehicle step fails', async () => {
    mock([ok({ id: 'c1' }), { status: 400, body: { success: false, message: 'bad vehicle' } }]);
    const r = await onboarding.handlers.add_new_customer({ firstName: 'A', lastName: 'B', allowDuplicate: true, vehicle: { make: 'Ford', model: 'F-150' } });
    const out = parse(r);
    assert.ok(r.isError);
    assert.equal(out.created, true);
    assert.match(out.warning, /do not create the customer again/);
  });
});
