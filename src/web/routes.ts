// HTTP routes for the estimate website (/app page, /api/* JSON + a streamed chat).
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { cleanVin, vinCheckOk, decodeVin } from '../tools/vin.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkLogin, clearCookie, currentUser, deny, ipOf, isSecure, lockedOut, sessionCookie, users, type User } from './auth.js';
import { apiConfigured, newConversation, runTurn, type Conversation } from './agent.js';
import { runTool } from '../registry.js';
import { pricingNow } from '../tech/price.js';
import { jarvisRunning } from '../jarvis.js';
import { quickPrice, quickNow } from './quick.js';

type Row = Record<string, unknown>;

const conversations = new Map<string, Conversation>();
const approvals = new Map<string, { user: string; resolve: (ok: boolean) => void }>();
const CONV_TTL = 8 * 60 * 60 * 1000;
setInterval(() => { const now = Date.now(); for (const [k, c] of conversations) if (now - c.updated > CONV_TTL) conversations.delete(k); }, 30 * 60 * 1000).unref?.();
let activeChats = 0;

// Conversations are kept on the volume so a restart (e.g. an update) doesn't make the estimator forget the chat.
const convFile = () => (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'conversations.json') : '');
try {
  const f = convFile();
  if (f) {
    const saved = JSON.parse(readFileSync(f, 'utf8')) as Record<string, Conversation>;
    const now = Date.now();
    for (const [k, c] of Object.entries(saved)) if (c && Array.isArray(c.turns) && now - c.updated < CONV_TTL) conversations.set(k, c);
  }
} catch { /* no saved conversations yet */ }
let convWrite: Promise<void> = Promise.resolve();
function saveConversations(): void {
  const f = convFile();
  if (!f) return;
  const snapshot = JSON.stringify(Object.fromEntries(conversations));
  convWrite = convWrite.then(async () => {
    await mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp`;
    await writeFile(tmp, snapshot);
    await rename(tmp, f);
  }).catch(() => {});
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 2_000_000): Promise<Row> {
  if (!String(req.headers['content-type'] ?? '').includes('application/json')) throw Object.assign(new Error('Expected JSON'), { status: 415 });
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Row; }
  catch { throw Object.assign(new Error('Bad JSON'), { status: 400 }); }
}

async function servePage(res: ServerResponse): Promise<void> {
  try {
    const html = await readFile(path.join(process.cwd(), 'public', 'app.html'));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    });
    res.end(html);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Page missing');
  }
}

/* ---- image transcription for the knowledge base (photos, scanned pages) ---- */
async function transcribe(title: string, images: Array<{ mediaType: string; data: string }>): Promise<string> {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': String(process.env.ANTHROPIC_API_KEY), 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6', max_tokens: 8000,
      messages: [{ role: 'user', content: [
        ...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } })),
        { type: 'text', text: `These ${images.length} image(s) are consecutive pages of a document called "${title}" from an auto repair shop (price list, labor guide, policy or estimate). Transcribe ALL the text exactly, in reading order. Write tables one row per line with cells separated by " | ", keeping the header row. Keep every number, part number, price and unit exactly as printed. Output only the transcription.` },
      ] }],
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Row;
  if (!res.ok) throw new Error(String(((data.error ?? {}) as Row).message ?? `Claude API error ${res.status}`));
  return ((data.content ?? []) as Row[]).filter((b) => b.type === 'text').map((b) => String(b.text)).join('\n').trim();
}

/* ---- VIN from a photo (VIN plate, door-jamb sticker, windshield, registration) ---- */
async function readVinPhoto(image: { mediaType: string; data: string }): Promise<Row> {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': String(process.env.ANTHROPIC_API_KEY), 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6', max_tokens: 300,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
        { type: 'text', text: 'Find the vehicle VIN in this photo (VIN plate, door-jamb sticker, windshield tag, registration or insurance card). A VIN has exactly 17 characters, letters and digits, never I, O or Q. Reply with JSON only: {"vin": "<17 chars or empty>", "alternatives": ["<other readings if a character is unclear>"]}' },
      ] }],
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Row;
  if (!res.ok) throw new Error(String(((data.error ?? {}) as Row).message ?? `Claude API error ${res.status}`));
  const text = ((data.content ?? []) as Row[]).filter((b) => b.type === 'text').map((b) => String(b.text)).join('');
  let parsed: Row = {};
  try { parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Row; } catch { /* below */ }
  // Prefer the reading whose check digit is right.
  const tries = [parsed.vin, ...(Array.isArray(parsed.alternatives) ? parsed.alternatives : [])].map(cleanVin).filter((v) => v.length === 17);
  const vin = tries.find(vinCheckOk) ?? tries[0];
  if (!vin) return { found: false };
  let decoded: Row = {};
  try { decoded = await decodeVin(vin); } catch { /* decoder down */ }
  return { found: true, vin, checkDigitOk: vinCheckOk(vin), decoded };
}

/** Returns true when the request was for the website. */
export async function handleWeb(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  if (p === '/app' || p === '/app/') { await servePage(res); return true; }
  // Phone-app install files for the estimator.
  const APPFILES: Record<string, [string, string]> = { '/app/manifest.webmanifest': ['app.webmanifest', 'application/manifest+json'], '/app/icon-192.png': ['app-icon-192.png', 'image/png'], '/app/icon-512.png': ['app-icon-512.png', 'image/png'], '/app/sw.js': ['sw.js', 'text/javascript; charset=utf-8'] };
  if (APPFILES[p] && req.method === 'GET') {
    try {
      const [f, type] = APPFILES[p];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': f === 'sw.js' ? 'no-cache' : 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', ...(f === 'sw.js' ? { 'Service-Worker-Allowed': '/app' } : {}) });
      res.end(await readFile(path.join(process.cwd(), 'public', f)));
    } catch { res.writeHead(404); res.end(); }
    return true;
  }
  if (p === '/app/logo.png' && req.method === 'GET') {
    try {
      const img = await readFile(path.join(process.cwd(), 'public', 'logo.png'));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      res.end(img);
    } catch { res.writeHead(404); res.end(); }
    return true;
  }
  if (!p.startsWith('/api/')) return false;

  const secure = isSecure(req);
  try {
    /* ---- sign-in ---- */
    // Public and harmless: how many estimates are running right now, so an update can wait for them.
    if (p === '/api/busy' && req.method === 'GET') { json(res, 200, { activeChats: activeChats + pricingNow() + jarvisRunning() + quickNow() }); return true; }
    if (p === '/api/login' && req.method === 'POST') {
      const ip = ipOf(req);
      if (lockedOut(ip)) { deny(res, 429, 'Too many attempts. Try again in 15 minutes.'); return true; }
      if (users().size === 0) { deny(res, 503, 'No accounts are set up yet (APP_USERS on Railway).'); return true; }
      const b = await readBody(req, 10_000);
      const u = checkLogin(ip, String(b.username ?? ''), String(b.password ?? ''));
      if (!u) { deny(res, 401, 'Wrong username or password.'); return true; }
      json(res, 200, { user: u, ai: apiConfigured() }, { 'Set-Cookie': sessionCookie(u, secure) });
      return true;
    }
    if (p === '/api/logout' && req.method === 'POST') { json(res, 200, { ok: true }, { 'Set-Cookie': clearCookie(secure) }); return true; }

    const user = currentUser(req);
    if (!user) { deny(res, 401, 'Please sign in.'); return true; }
    const admin = (u: User) => { if (!u.admin) { deny(res, 403, 'Only admins can do that.'); return false; } return true; };

    if (p === '/api/me' && req.method === 'GET') { json(res, 200, { user, ai: apiConfigured() }); return true; }

    if (p === '/api/status' && req.method === 'GET') {
      const out: Row = {};
      try { out.history = await runTool('job_history_status'); out.connected = true; } catch (e) { out.connected = false; out.error = (e as Error).message; }
      try { const l = await runTool<Row>('list_estimates', { limit: 1 }); out.estimates = { total: l.total, rated: l.rated, averageRating: l.averageRating }; } catch { /* ignore */ }
      json(res, 200, out); return true;
    }

    /* ---- chat (streamed as server-sent events) ---- */
    if (p === '/api/chat' && req.method === 'POST') {
      if (!apiConfigured()) { deny(res, 503, 'Claude is not set up yet (ANTHROPIC_API_KEY on Railway).'); return true; }
      const b = await readBody(req, 50_000);
      const message = String(b.message ?? '').trim();
      if (!message) { deny(res, 400, 'Empty message'); return true; }
      const cid = typeof b.conversationId === 'string' && b.conversationId ? b.conversationId : randomUUID();
      const key = `${user.name}:${cid}`;
      const conv = conversations.get(key) ?? newConversation();
      conversations.set(key, conv);

      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const send = (event: string, data: unknown) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
      const ctl = new AbortController();
      const mine = new Set<string>();
      res.on('close', () => { ctl.abort(); for (const id of mine) { approvals.get(id)?.resolve(false); approvals.delete(id); } });
      const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);
      send('start', { conversationId: cid });
      const approve = (title: string, summary: string) => new Promise<boolean>((resolve) => {
        const id = randomUUID(); mine.add(id);
        const timer = setTimeout(() => { approvals.delete(id); resolve(false); }, 15 * 60 * 1000);
        approvals.set(id, { user: user.name, resolve: (ok) => { clearTimeout(timer); mine.delete(id); resolve(ok); } });
        send('approval', { id, title, summary });
      });
      activeChats++;
      try {
        await runTurn(conv, message, send, approve, ctl.signal);
      } catch (e) {
        send('error', { message: ctl.signal.aborted ? 'Stopped.' : (e as Error).message });
      } finally {
        activeChats--; saveConversations();
        clearInterval(ping); send('done', {}); res.end();
      }
      return true;
    }
    if (p === '/api/approve' && req.method === 'POST') {
      const b = await readBody(req, 5_000);
      const a = approvals.get(String(b.id ?? ''));
      if (!a || a.user !== user.name) { deny(res, 404, 'That approval has expired.'); return true; }
      approvals.delete(String(b.id)); a.resolve(b.ok === true);
      json(res, 200, { ok: true }); return true;
    }
    if (p === '/api/new' && req.method === 'POST') {
      const b = await readBody(req, 5_000);
      conversations.delete(`${user.name}:${String(b.conversationId ?? '')}`); saveConversations();
      json(res, 200, { ok: true }); return true;
    }

    /* ---- estimate library ---- */
    if (p === '/api/vin-photo' && req.method === 'POST') {
      if (!apiConfigured()) { deny(res, 503, 'Claude is not set up yet (ANTHROPIC_API_KEY on Railway).'); return true; }
      const b = await readBody(req, 8_000_000);
      const im = b.image as { mediaType?: string; data?: string } | undefined;
      if (!im || !/^image\/(jpeg|png|webp)$/.test(String(im.mediaType)) || typeof im.data !== 'string') { deny(res, 400, 'Send one JPEG/PNG/WebP photo.'); return true; }
      json(res, 200, await readVinPhoto({ mediaType: String(im.mediaType), data: im.data }));
      return true;
    }
    if (p === '/api/quick' && req.method === 'POST') {
      if (!apiConfigured()) { deny(res, 503, 'Claude is not set up yet (ANTHROPIC_API_KEY on Railway).'); return true; }
      const b = await readBody(req, 5_000);
      try { json(res, 200, await quickPrice({ vehicle: String(b.vehicle ?? ''), job: String(b.job ?? ''), km: Number(b.km) || undefined })); }
      catch (e) { deny(res, 400, (e as Error).message); }
      return true;
    }
    if (p === '/api/estimates' && req.method === 'GET') { json(res, 200, await runTool('list_estimates', { limit: 200 })); return true; }
    if (p === '/api/estimates/rate' && req.method === 'POST') {
      const b = await readBody(req, 20_000);
      json(res, 200, await runTool('rate_estimate', { orderId: b.orderId, rating: b.rating, feedback: b.feedback, changes: b.changes, ratedBy: user.name }));
      return true;
    }

    /* ---- knowledge base (admins) ---- */
    if (p.startsWith('/api/kb')) {
      if (!admin(user)) return true;
      if (p === '/api/kb' && req.method === 'GET') { json(res, 200, await runTool('list_knowledge')); return true; }
      if (p === '/api/kb/search' && req.method === 'GET') { json(res, 200, await runTool('search_knowledge', { query: url.searchParams.get('q') ?? '', limit: 5 })); return true; }
      if (p === '/api/kb/add' && req.method === 'POST') {
        const b = await readBody(req, 400_000);
        json(res, 200, await runTool('add_knowledge_document', pick(b, ['title', 'category', 'notes', 'sourceName', 'text', 'documentId'])));
        return true;
      }
      if (p === '/api/kb/delete' && req.method === 'POST') { const b = await readBody(req, 5_000); json(res, 200, await runTool('delete_knowledge_document', { id: b.id })); return true; }
      if (p === '/api/kb/transcribe' && req.method === 'POST') {
        if (!apiConfigured()) { deny(res, 503, 'Claude is not set up yet (ANTHROPIC_API_KEY on Railway).'); return true; }
        const b = await readBody(req, 30_000_000);
        const imgs = (Array.isArray(b.images) ? b.images : []).slice(0, 5) as Array<{ mediaType: string; data: string }>;
        if (!imgs.length || imgs.some((im) => !/^image\/(jpeg|png|webp|gif)$/.test(String(im.mediaType)) || typeof im.data !== 'string')) { deny(res, 400, 'Send 1-5 JPEG/PNG/WebP images.'); return true; }
        json(res, 200, { text: await transcribe(String(b.title ?? 'document'), imgs) });
        return true;
      }
    }
    deny(res, 404, 'Not found');
    return true;
  } catch (e) {
    const status = (e as { status?: number }).status ?? 500;
    if (!res.headersSent) deny(res, status, status === 500 ? (e as Error).message : (e as Error).message);
    else res.end();
    return true;
  }
}

function pick(o: Row, keys: string[]): Row { return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])); }
