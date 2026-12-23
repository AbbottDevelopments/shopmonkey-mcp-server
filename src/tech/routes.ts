// The technician tool at /tech and the advisor's list at /tech/bay.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { currentUser, isSecure } from '../web/auth.js';
import { clearTechCookie, techCookie, techLogin, techUser } from './auth.js';
import { addPhoto, load, photosFor, readPhoto, removePhoto, save } from './store.js';
import { editable, fail, findJob, getInspections, getOrder, inspectionOut, job, listTemplates, saveItem, startInspection, today, type Row } from './shop.js';
import { retry, showJob, sortSpeech, syncFindings } from './price.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CSP = ["default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com', "img-src 'self' data: blob:", "connect-src 'self'", "manifest-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"].join('; ');
const FILES: Record<string, [string, string]> = {
  '/tech': ['tech.html', 'text/html; charset=utf-8'], '/tech/bay': ['bay.html', 'text/html; charset=utf-8'],
  '/tech/manifest.webmanifest': ['tech.webmanifest', 'application/manifest+json'], '/tech/icon.png': ['tech-icon.png', 'image/png'],
};

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): true {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(JSON.stringify(body)); return true;
}
async function body(req: IncomingMessage, limit = 50_000): Promise<Row> {
  if (!String(req.headers['content-type'] ?? '').includes('application/json')) throw fail(415, 'Expected JSON');
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) throw fail(413, 'That is too large to send.'); chunks.push(c as Buffer); }
  try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown; if (v && typeof v === 'object' && !Array.isArray(v)) return v as Row; } catch { /* below */ }
  throw fail(400, 'Bad JSON');
}
const id = (x: unknown): string => { if (typeof x !== 'string' || !UUID.test(x)) throw fail(400, 'Bad id'); return x.toLowerCase(); };

export async function handleTech(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname.length > 1 ? url.pathname.replace(/\/$/, '') : url.pathname;
  if (p !== '/tech' && !p.startsWith('/tech/')) return false;
  const secure = isSecure(req), get = req.method === 'GET', post = req.method === 'POST';
  try {
    if (get && FILES[p]) {
      const [name, type] = FILES[p];
      const data = await readFile(path.join(process.cwd(), 'public', name));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': name.endsWith('.png') ? 'public, max-age=86400' : 'no-store', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
      res.end(data); return true;
    }
    if (!p.startsWith('/tech/api/')) throw fail(404, 'Not found');
    const route = p.slice('/tech/api/'.length);

    if (route === 'login' && post) {
      const b = await body(req, 10_000);
      const u = techLogin(req, String(b.username ?? ''), String(b.password ?? ''));
      if (u === 'locked') throw fail(429, 'Too many attempts. Try again in 15 minutes.');
      if (!u) throw fail(401, 'Wrong name or password.');
      return json(res, 200, { name: u.name, role: u.role, linked: !!u.shopId }, { 'Set-Cookie': techCookie(u, secure) });
    }
    if (route === 'logout' && post) return json(res, 200, { ok: true }, { 'Set-Cookie': clearTechCookie(secure) });

    /* ---- advisors only: uses the estimator's own sign-in ---- */
    if (route === 'bay' || route.startsWith('bay/')) {
      if (!currentUser(req)) throw fail(401, 'Sign in to the estimator first.');
      const s = await load(), all = Object.values(s.findings);
      if (route === 'bay/count' && get) return json(res, 200, { count: new Set(all.filter((f) => !f.done && !['waiting', 'pricing', 'already'].includes(f.state)).map((f) => f.orderId)).size });
      if (route === 'bay' && get) {
        const photos = Object.values(s.photos);
        const recent = all.filter((f) => !f.done || Date.now() - f.at < 14 * 86400_000).sort((a, b) => b.at - a.at).slice(0, 300);
        return json(res, 200, { findings: recent.map((f) => ({ ...f, photos: photos.filter((x) => x.itemId === f.itemId).map((x) => x.id) })) });
      }
      const b = await body(req);
      if (route === 'bay/show' && post) { await showJob(String(b.key)); return json(res, 200, { ok: true }); }
      if (route === 'bay/retry' && post) { await retry(String(b.key)); return json(res, 200, { ok: true }); }
      if (route === 'bay/done' && post) { const o = id(b.orderId); for (const f of all) if (f.orderId === o && !['waiting', 'pricing'].includes(f.state)) f.done = true; await save(); return json(res, 200, { ok: true }); }
      throw fail(404, 'Not found');
    }

    const user = techUser(req);
    if (!user) throw fail(401, 'Please sign in.');
    if (route === 'me' && get) return json(res, 200, { name: user.name, role: user.role, linked: !!user.shopId });
    if (route === 'today' && get) return json(res, 200, await today(user, url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? ''));
    if (route === 'find' && get) return json(res, 200, { id: await findJob(url.searchParams.get('q') ?? '') });
    if (route === 'templates' && get) return json(res, 200, { templates: await listTemplates() });
    if (route === 'job' && get) {
      const o = id(url.searchParams.get('id'));
      const [j, ph, s] = [await job(o), await photosFor(o), await load()];
      return json(res, 200, { ...j, photos: ph.map((x) => ({ id: x.id, itemId: x.itemId, mine: x.by === user.name })), findings: Object.values(s.findings).filter((f) => f.orderId === o).map((f) => ({ itemId: f.itemId, state: f.state })) });
    }
    if (route.startsWith('photo/') && get) {
      const pid = id(route.slice(6));
      if (!(await load()).photos[pid]) throw fail(404, 'Photo not found');
      const data = await readPhoto(pid);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
      res.end(data); return true;
    }
    if (route === 'start' && post) { const b = await body(req); return json(res, 200, await startInspection(id(b.orderId), b.templateId ? id(b.templateId) : undefined)); }
    if (route === 'item' && post) {
      const b = await body(req);
      const r = await saveItem(user, id(b.orderId), id(b.inspectionId), id(b.itemId), b.status == null ? null : String(b.status), String(b.note ?? ''));
      await syncFindings(r.order, r.inspection, user.name);
      return json(res, 200, r.inspection);
    }
    if (route === 'send' && post) {
      const b = await body(req), o = await editable(id(b.orderId));
      const ins = (await getInspections(o, true)).find((i) => i.id === b.inspectionId);
      if (!ins) throw fail(404, 'That inspection is gone.');
      await syncFindings(o, await inspectionOut(ins), user.name, true);
      return json(res, 200, { ok: true });
    }
    if (route === 'sort' && post) {
      const b = await body(req), text = String(b.text ?? '').trim();
      if (!text) throw fail(400, 'Nothing was said.');
      const ins = (await getInspections(await getOrder(id(b.orderId)))).find((i) => i.id === b.inspectionId);
      if (!ins) throw fail(404, 'That inspection is gone.');
      return json(res, 200, await sortSpeech((await inspectionOut(ins)).items as Row[], text));
    }
    if (route === 'photo' && post) {
      const b = await body(req, 4_000_000), orderId = id(b.orderId), itemId = id(b.itemId);
      const bytes = Buffer.from(String(b.data ?? ''), 'base64');
      if (bytes.length < 100 || bytes.length > 2_500_000 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw fail(400, 'That photo could not be read.');
      const ins = await getInspections(await editable(orderId));
      if (!ins.some((i) => (i.items as Row[]).some((x) => x.id === itemId))) throw fail(404, 'That inspection item is gone.');
      const ph = await addPhoto({ id: id(b.id), orderId, itemId, by: user.name }, bytes);
      return json(res, 200, { id: ph.id });
    }
    if (route === 'photo/delete' && post) {
      const pid = id((await body(req)).id), ph = (await load()).photos[pid];
      if (ph && ph.by !== user.name && user.role !== 'advisor') throw fail(403, 'Only the person who took it can remove it.');
      if (ph) await removePhoto(pid);
      return json(res, 200, { ok: true });
    }
    throw fail(404, 'Not found');
  } catch (e) {
    const status = (e as { status?: number }).status ?? 502;
    if (!res.headersSent) json(res, status, { error: (e as Error).message }); else res.end();
    return true;
  }
}
