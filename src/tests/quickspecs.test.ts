// Quick specs in the tech tool: oil, transmission fluid and wheel torque, two sources each, cached per vehicle.
import { it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { quickSpecs, _resetGuides } from '../tech/guide.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.ANTHROPIC_API_KEY; });

it('sorts confirmed specs into oil, trans fluid and wheel torque, and hides unconfirmed ones', async () => {
  process.env.ANTHROPIC_API_KEY = 'k'; process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'qs-')); _resetGuides();
  const a = 'https://honda-oem.example/crv', b = 'https://fluids.example/crv-2013';
  let asked = 0, prompt = '';
  const reply = { title: 'Quick reference specs', sections: [{ title: 'Reference', steps: [{ text: 'See specs' }] }], specs: [
    { id: 's1', item: 'Engine oil viscosity and spec', kind: 'fluid', value: '0W-20 API SN', sources: [{ url: a }, { url: b }] },
    { id: 's2', item: 'Engine oil capacity with filter', kind: 'capacity', value: '4.4 L', sources: [{ url: a }, { url: b }] },
    { id: 's3', item: 'Automatic transmission fluid type', kind: 'fluid', value: 'Honda ATF DW-1', sources: [{ url: a }, { url: b }] },
    { id: 's4', item: 'Transmission fluid capacity, drain and refill', kind: 'capacity', value: '2.5 L', sources: [{ url: a }] },
    { id: 's5', item: 'Wheel lug nut torque', kind: 'torque', value: '108 N·m (80 lb-ft)', sources: [{ url: a }, { url: b }] },
  ] };
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    if (!String(u).includes('anthropic')) return new Response('{}', { status: 404 });
    asked++; prompt = String((JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0].content);
    return new Response(JSON.stringify({ content: [
      { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: a }, { type: 'web_search_result', url: b }] },
      { type: 'text', text: JSON.stringify(reply) }] }));
  }) as typeof fetch;
  const r = await quickSpecs({ vehicle: '2013 Honda CR-V', vin: '' });
  const by = Object.fromEntries((r.rows as Array<{ key: string; values: { value: string }[]; confirmed: boolean }>).map((x) => [x.key, x]));
  assert.equal(by.oilType.values[0].value, '0W-20 API SN');
  assert.equal(by.oilCap.values[0].value, '4.4 L');
  assert.equal(by.transType.values[0].value, 'Honda ATF DW-1');
  assert.equal(by.transCap.confirmed, false, 'one source is not enough: shown as not confirmed');
  assert.equal(by.wheel.values[0].value, '108 N·m (80 lb-ft)');
  assert.match(prompt, /wheel lug nut torque/);
  await quickSpecs({ vehicle: '2013 Honda CR-V', vin: '' });
  assert.equal(asked, 1, 'looked up once per vehicle, then saved');
});
