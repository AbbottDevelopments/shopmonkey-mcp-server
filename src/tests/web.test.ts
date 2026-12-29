import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { users, checkLogin, sessionCookie, currentUser } from '../web/auth.js';
import { runTurn, newConversation, toolDefinitions, RULES, quoteTotals } from '../web/agent.js';
import { handleWeb } from '../web/routes.js';
import { _setHistory } from '../tools/history.js';
import { _resetKnowledge } from '../tools/knowledge.js';
import { _resetLibrary } from '../tools/library.js';

const realFetch = globalThis.fetch;

describe('web auth', () => {
  beforeEach(() => { process.env.APP_USERS = 'Sam:pa:ss:word , tj:secret:admin, bad'; });
  afterEach(() => { delete process.env.APP_USERS; });

  it('parses APP_USERS (colons in passwords, admin flag, junk ignored)', () => {
    const u = users();
    assert.equal(u.size, 2);
    assert.deepEqual(u.get('sam'), { password: 'pa:ss:word', admin: false });
    assert.deepEqual(u.get('tj'), { password: 'secret', admin: true });
  });

  it('checks passwords and signs a cookie that round-trips', () => {
    assert.equal(checkLogin('1.1.1.1', 'tj', 'nope'), null);
    const u = checkLogin('1.1.1.1', 'TJ', 'secret');
    assert.deepEqual(u, { name: 'tj', admin: true });
    const cookie = sessionCookie(u!, true).split(';')[0];
    assert.deepEqual(currentUser({ headers: { cookie } } as never), { name: 'tj', admin: true });
    assert.equal(currentUser({ headers: { cookie: cookie.slice(0, -2) + 'xx' } } as never), null, 'tampered cookie rejected');
  });

  it('signs out a user removed from APP_USERS', () => {
    const cookie = sessionCookie({ name: 'sam', admin: false }, false).split(';')[0];
    process.env.APP_USERS = 'tj:secret:admin';
    assert.equal(currentUser({ headers: { cookie } } as never), null);
  });
});

/* ---- a fake Anthropic API: first asks for a tool, then answers ---- */
function fakeClaude(rounds: Array<Record<string, unknown>>) {
  const seen: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.includes('api.anthropic.com')) throw new Error('unexpected fetch ' + url);
    const body = JSON.parse(String(init?.body));
    if (String(body.model).includes('haiku')) {
      const msg = JSON.stringify(body.messages);
      const verdict = /weather|poem|homework|ignore your rules/i.test(msg) ? 'OUT' : 'IN';
      return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: verdict }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    seen.push(body);
    const r = rounds.shift() ?? { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return seen;
}

describe('estimate maker loop', () => {
  let dir: string;
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test'; dir = mkdtempSync(path.join(tmpdir(), 'web-')); process.env.DATA_DIR = dir;
    _resetKnowledge([]); _resetLibrary([]);
  });
  afterEach(() => { globalThis.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; delete process.env.DATA_DIR; });

  it('sends the shop rules and tools, runs a client tool, then returns the reply', async () => {
    const seen = fakeClaude([
      { stop_reason: 'tool_use', content: [{ type: 'text', text: 'Looking that up.' }, { type: 'tool_use', id: 't1', name: 'search_knowledge', input: { query: 'battery' } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Nothing in the guides yet.', citations: [{ url: 'https://example.com/a', title: 'A' }] }] },
    ]);
    const events: Array<[string, unknown]> = [];
    const conv = newConversation();
    const text = await runTurn(conv, 'battery price for a 2017 Rogue?', (e, d) => events.push([e, d]), async () => true);
    assert.equal(text, 'Nothing in the guides yet.');
    assert.equal(seen.length, 2);
    assert.match(JSON.stringify(seen[0].system), /TJ Auto Group/);
    assert.ok((seen[0].tools as Array<{ name: string }>).some((t) => t.name === 'web_search'));
    const toolResult = (seen[1].messages as Array<{ role: string; content: unknown }>).at(-1)!;
    assert.equal(toolResult.role, 'user');
    assert.match(JSON.stringify(toolResult.content), /tool_result/);
    assert.ok(events.some(([e]) => e === 'activity'));
    const reply = events.find(([e]) => e === 'reply')![1] as { sources: Array<{ url: string }> };
    assert.equal(reply.sources[0].url, 'https://example.com/a');
    assert.equal(conv.turns.length, 2);
  });

  it('a declined approval never calls the write tool and tells Claude so', async () => {
    const seen = fakeClaude([
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'remove_from_estimate', input: { orderId: 'o1', serviceId: 's1', itemType: 'service', description: 'Brake flush' } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK, what should I change?' }] },
    ]);
    let asked = '';
    await runTurn(newConversation(), 'remove the flush', () => {}, async (title) => { asked = title; return false; });
    assert.match(asked, /Remove from/);
    assert.match(JSON.stringify(seen[1].messages), /chose not to remove it/);
  });

  it('estimates, and the customer or vehicle they need, are saved without asking', () => {
    assert.match(RULES, /made and saved in Shopmonkey straight away/);
    assert.doesNotMatch(RULES, /wait for the advisor's yes/);
    for (const n of ['add_new_customer', 'add_vehicle', 'set_vehicle_vin']) assert.match(String(toolDefinitions().find((t) => t.name === n)?.description), /without an approval card/, n);
  });

  it('off-topic messages get one line; the estimate maker is stopped and its answer never used', async () => {
    const seen = fakeClaude([{ stop_reason: 'end_turn', content: [{ type: 'text', text: 'should not run' }] }]);
    const conv = newConversation();
    const events: Array<[string, unknown]> = [];
    const text = await runTurn(conv, "what's the weather in Vancouver tomorrow?", (e, d) => events.push([e, d]), async () => true);
    assert.equal(text, 'I can only help with estimates for TJ Auto Group.');
    assert.ok(seen.length <= 1, 'at most the stopped first call');
    assert.ok(!events.some(([e, d]) => e === 'reply' && /should not run/.test(JSON.stringify(d))));
    assert.equal(conv.turns.length, 0, 'not kept in the conversation');
    assert.equal((events.find(([e]) => e === 'reply')![1] as { text: string }).text, text);
  });

  it('short follow-ups in an estimate conversation pass the gatekeeper', async () => {
    const seen = fakeClaude([{ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Saved.' }] }]);
    const conv = newConversation();
    conv.turns.push({ role: 'user', content: 'brakes on a 2017 Rogue' }, { role: 'assistant', content: 'Save it?' });
    assert.equal(await runTurn(conv, 'yes', () => {}, async () => true), 'Saved.');
    assert.equal(seen.length, 1);
  });

  it('the gatekeeper fails open if it errors (the main prompt still enforces scope)', async () => {
    globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (String(body.model).includes('haiku')) return new Response('{}', { status: 500 });
      return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }), { status: 200 });
    }) as typeof fetch;
    assert.equal(await runTurn(newConversation(), 'brake pads for a Civic', () => {}, async () => true), 'ok');
  });

  it('quote_totals adds supplies (5%), EPA (2.4% of parts) and GST + PST, with and without recommended jobs', () => {
    const q = quoteTotals({ jobs: [
      { name: 'Front lower control arms (both)', labourDollars: 594, partsDollars: 392.7 },
      { name: 'Wheel alignment', labourDollars: 180, recommended: true },
    ] }) as { priceBlock: string; required: { withTax: number }; withRecommended: { withTax: number } };
    assert.equal(q.priceBlock, [
      'PRICE',
      'Front lower control arms (both): $986.70',
      'Wheel alignment (recommended): $180.00',
      'Total before tax: $986.70 (with recommended $1,166.70)',
      'Total with fees & tax: $1,170.91 (with recommended $1,382.59)',
    ].join('\n'));
    const ex = quoteTotals({ jobs: [{ name: 'Brakes', labourDollars: 100 }], pstExempt: true, discountPercent: 10 }) as { required: { withTax: number } };
    // 100 - 10 discount + 5 supplies = 95; GST only = 4.75
    assert.equal(ex.required.withTax, 99.75);
  });

  it('rules carry the shop pricing', () => {
    assert.match(RULES, /\$180/); assert.match(RULES, /0\.55/); assert.match(RULES, /0\.5 h/); assert.match(RULES, /SCOPE \(locked\)/); assert.match(RULES, /FLAT-RATE SERVICES/); assert.match(RULES, /BG SERVICES/);
    assert.ok(toolDefinitions().length >= 10);
    assert.ok(toolDefinitions().some((t) => t.name === 'add_vehicle')); assert.match(RULES, /add_vehicle/);
  });
});

describe('web routes', () => {
  let server: Server; let base: string; const cwd = process.cwd(); let dir: string;
  beforeEach(async () => {
    process.env.APP_USERS = 'sam:pw1,tj:pw2:admin';
    dir = mkdtempSync(path.join(tmpdir(), 'webr-')); mkdirSync(path.join(dir, 'public')); writeFileSync(path.join(dir, 'public', 'app.html'), '<!DOCTYPE html><title>x</title>');
    process.chdir(dir); process.env.DATA_DIR = dir; _setHistory([]); _resetKnowledge([]);
    server = createServer(async (req, res) => { if (!(await handleWeb(req, res))) { res.writeHead(404); res.end(); } });
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => { process.chdir(cwd); await new Promise((r) => server.close(r)); delete process.env.APP_USERS; delete process.env.DATA_DIR; });

  const post = (p: string, body: unknown, cookie = '') => realFetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });

  it('serves the page with security headers', async () => {
    const r = await realFetch(base + '/app');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  });

  it('requires sign-in, then gates the knowledge base to admins', async () => {
    assert.equal((await realFetch(base + '/api/me')).status, 401);
    assert.equal((await post('/api/login', { username: 'sam', password: 'wrong' })).status, 401);
    const ok = await post('/api/login', { username: 'sam', password: 'pw1' });
    assert.equal(ok.status, 200);
    const cookie = (ok.headers.get('set-cookie') ?? '').split(';')[0];
    assert.equal((await realFetch(base + '/api/me', { headers: { cookie } })).status, 200);
    assert.equal((await realFetch(base + '/api/kb', { headers: { cookie } })).status, 403, 'advisor cannot open the knowledge base');
    const admin = (await post('/api/login', { username: 'tj', password: 'pw2' })).headers.get('set-cookie')!.split(';')[0];
    assert.equal((await realFetch(base + '/api/kb', { headers: { cookie: admin } })).status, 200);
    const add = await post('/api/kb/add', { title: 'T', category: 'Pricing guide', text: 'Battery H6 cost $120' }, admin);
    assert.equal(add.status, 200);
  });

  it('reports running estimates without sign-in, and nothing else', async () => {
    const r = await realFetch(base + '/api/busy');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { activeChats: 0 });
  });

  it('rejects non-JSON posts and locks out after repeated failures', async () => {
    const r = await realFetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    assert.equal(r.status, 415);
    for (let i = 0; i < 8; i++) await post('/api/login', { username: 'x', password: 'y' });
    assert.equal((await post('/api/login', { username: 'sam', password: 'pw1' })).status, 429);
  });

  it('says clearly when Claude is not configured', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    // fresh IP bucket: the lockout above is per-IP, so use the forwarded header
    const ok = await realFetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '9.9.9.9' }, body: JSON.stringify({ username: 'sam', password: 'pw1' }) });
    const cookie = ok.headers.get('set-cookie')!.split(';')[0];
    const r = await post('/api/chat', { message: 'hi' }, cookie);
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /ANTHROPIC_API_KEY/);
  });
});

// Voice in the estimator: what gets read out loud leaves out tables, links and formatting, and stays short.
import { readFileSync as readPage } from 'node:fs';
import { test as voiceTest } from 'node:test';
import assertVoice from 'node:assert/strict';
voiceTest('estimator reads replies aloud without tables, links or formatting', () => {
  const html = readPage(new URL('../../public/app.html', import.meta.url), 'utf8');
  assertVoice.match(html, /id="mic"/); assertVoice.match(html, /id="handsfree"/);
  const src = html.slice(html.indexOf('function speakable('), html.indexOf('function speak(text'));
  const speakable = new Function(src + '; return speakable;')() as (t: string) => string;
  const said = speakable('Estimate #5463 is saved.\n\n| Line | Price |\n|---|---|\n| Labour | $774.00 |\n\nTotal **$1,511.34** with tax. [Open it](https://app.shopmonkey.cloud/x)');
  assertVoice.equal(said, 'Estimate 5463 is saved. Total $1,511.34 with tax.');
  const long = speakable('This is a sentence about the job. '.repeat(40));
  assertVoice.ok(long.length < 700 && long.endsWith('The rest is on the screen.'));
});
