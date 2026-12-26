import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'jarvis-'));
process.env.SHOPMONKEY_API_KEY = 'k'; process.env.ANTHROPIC_API_KEY = 'k'; process.env.JARVIS_KEY = 'k'.repeat(40);
const { fakeWorld, ID } = await import('./tech-fake.js');
const { handleJarvis, jarvisRunning, SOON } = await import('../jarvis.js');

type Row = Record<string, any>;
describe("Jarvis's door", () => {
  let server: Server, base = '', world: ReturnType<typeof fakeWorld>, script: Row[] = [], shopFetch: typeof fetch;
  before(async () => {
    world = fakeWorld(); shopFetch = globalThis.fetch;
    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      if (!String(u).includes('api.anthropic.com')) return shopFetch(u, init);
      const b = JSON.parse(String(init?.body));
      const r = String(b.model).includes('haiku') ? { stop_reason: 'end_turn', content: [{ type: 'text', text: 'IN' }] } : script.shift() ?? { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
      return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    server = createServer((q, s) => { void handleJarvis(q, s); });
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/jarvis/`;
  });
  after(() => { world.restore(); server.close(); });
  const call = async (p: string, b?: Row, key = 'k'.repeat(40)): Promise<{ s: number; d: Row }> => {
    const r = await world.real(base + p, { method: b ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + key }, body: b && JSON.stringify(b) });
    return { s: r.status, d: await r.json() as Row };
  };

  it('refuses strangers everywhere', async () => {
    for (const k of ['', 'x', 'x'.repeat(40)]) assert.equal((await call('day?date=2026-12-25', undefined, k)).s, 401);
    assert.equal((await call('ask', { message: 'hi' }, 'nope')).s, 401);
  });
  it('shows the day, finds a job, and changes nothing', async () => {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Vancouver' });
    const r = await call(`day?date=${day}`); assert.equal(r.s, 200); assert.ok(!r.d.appointments.error, JSON.stringify(r.d.appointments));
    assert.ok(r.d.goal); assert.equal((await call('day?date=today')).s, 400);
    const j = await call(`job?id=${ID.open}`); assert.equal(j.s, 200); assert.match(JSON.stringify(j.d), /Rogue/);
    assert.equal((await call('job?id=../x')).s, 400); assert.equal((await call('order')).s, 404);
    assert.deepEqual(world.writes(), []);
  });
  it('answers in time even when Shopmonkey is slow', async () => {
    const was = globalThis.fetch; SOON.ms = 60;
    globalThis.fetch = (async (u: any, i?: RequestInit) => { await new Promise((r) => setTimeout(r, 400)); return was(u, i); }) as typeof fetch;
    try { const r = await call('day?date=2026-01-05'); assert.equal(r.s, 200); assert.match(r.d.appointments.notReady, /Ask again/); }
    finally { globalThis.fetch = was; SOON.ms = 20_000; }
  });
  it('runs the estimator and waits for a yes', async () => {
    const use = { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'remove_from_estimate', input: { orderId: ID.open, serviceId: 'x', itemType: 'service', description: 'Rear brakes' } }] };
    script = [use, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Left it.' }] }];
    const a = (await call('ask', { message: 'Take the rear brakes off' })).d;
    let s: Row = {};
    for (let n = 0; n < 50 && s.status !== 'asking' && s.status !== 'done'; n++) { await new Promise((r) => setTimeout(r, 40)); s = (await call(`ask/${a.id}`)).d; }
    if (s.status === 'asking') {
      assert.equal(jarvisRunning(), 1); assert.ok(s.approval.title);
      assert.equal((await call(`ask/${a.id}/answer`, { approval: 'wrong', ok: true })).s, 409);
      assert.equal((await call(`ask/${a.id}/answer`, { approval: s.approval.id, ok: false })).s, 200);
      for (let n = 0; n < 50 && s.status !== 'done'; n++) { await new Promise((r) => setTimeout(r, 40)); s = (await call(`ask/${a.id}`)).d; }
    } else assert.fail('it never asked: ' + JSON.stringify(s));
    assert.equal(s.text, 'Left it.'); assert.equal(jarvisRunning(), 0); assert.deepEqual(world.writes(), []);
    assert.equal((await call('ask/00000000-0000-4000-8000-000000000000')).s, 404);
  });
});
