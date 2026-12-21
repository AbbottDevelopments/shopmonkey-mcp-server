import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { users, checkLogin, sessionCookie, currentUser } from '../web/auth.js';
import { runTurn, newConversation, toolDefinitions, RULES } from '../web/agent.js';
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
    seen.push(JSON.parse(String(init?.body)));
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
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'create_estimate', input: { customerId: 'c1', vehicleId: 'v1', services: [{ name: 'Brakes' }] } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK, what should I change?' }] },
    ]);
    let asked = '';
    await runTurn(newConversation(), 'save it', () => {}, async (title) => { asked = title; return false; });
    assert.match(asked, /Save this estimate/);
    assert.match(JSON.stringify(seen[1].messages), /chose not to save/);
  });

  it('rules carry the shop pricing', () => {
    assert.match(RULES, /\$180/); assert.match(RULES, /0\.55/); assert.match(RULES, /0\.5 h/);
    assert.ok(toolDefinitions().length >= 10);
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
