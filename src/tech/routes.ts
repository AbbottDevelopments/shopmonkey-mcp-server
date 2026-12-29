// The technician tool at /tech and the advisor's list at /tech/bay.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { currentUser, isSecure } from '../web/auth.js';
import { acceptInvite, checkInvite, choosePassword, clearTechCookie, invite, listTeam, removeAccount, techLogin, techUser, type TechUser } from './auth.js';
import * as clock from './clock.js';
import * as goal from './goal.js';
import { wiringFor } from './wiring.js';
import { recallsFor } from './recalls.js';
import { addPhoto, addStored, linkByToken, linkFor, linkUrl, load, photosFor, readPhoto, removePhoto, save, setLink, type Photo } from './store.js';
import { MAX_VIDEO, VIDEO_TYPES, deleteObject, keyFor, mediaOrigin, mediaReady, newToken, presign, putObject } from './media.js';
import { addItem, editable, fail, findJob, getInspections, getOrder, inspectionOut, job, listTemplates, saveItem, startInspection, today, type Row } from './shop.js';
import { customerName, retry, showJob, sortSpeech, syncFindings } from './price.js';
import { readDash, saveMileage } from './dash.js';
import { guideFor } from './guide.js';
import { modelFor } from './model3d.js';
import { recentJobs, searchJobs } from './recent.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const csp = (): string => CSP.replace("img-src 'self' data: blob:", `img-src 'self' data: blob: ${mediaOrigin()}`.trim()) + `; media-src 'self' blob: ${mediaOrigin()}`.trimEnd();
const CSP = ["default-src 'self'", "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com', "img-src 'self' data: blob:", "connect-src 'self'", "manifest-src 'self'", "worker-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"].join('; ');
const FILES: Record<string, [string, string]> = {
  '/tech': ['tech.html', 'text/html; charset=utf-8'], '/tech/bay': ['bay.html', 'text/html; charset=utf-8'], '/tech/goal': ['goal.html', 'text/html; charset=utf-8'],
  '/tech/manifest.webmanifest': ['tech.webmanifest', 'application/manifest+json'], '/tech/icon.png': ['tech-icon.png', 'image/png'], '/tech/logo.png': ['logo.png', 'image/png'],
  '/tech/icon-192.png': ['tech-icon-192.png', 'image/png'], '/tech/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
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
const who = (u: TechUser): Row => ({ name: u.name, role: u.role, linked: !!u.shopId, mustChange: u.mustChange });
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
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': name.endsWith('.png') ? 'public, max-age=86400' : 'no-store', 'Content-Security-Policy': csp(), 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', ...(name === 'sw.js' ? { 'Service-Worker-Allowed': '/tech' } : {}) });
      res.end(data); return true;
    }
    // Public photo and video links (in Shopmonkey inspection notes): no sign-in, unguessable token.
    if (get && p.startsWith('/tech/m/')) return await mediaPage(res, p.slice('/tech/m/'.length));
    if (!p.startsWith('/tech/api/')) throw fail(404, 'Not found');
    const route = p.slice('/tech/api/'.length);

    if (route === 'login' && post) {
      const b = await body(req, 10_000);
      const r = await techLogin(req, String(b.email ?? ''), String(b.password ?? ''));
      return json(res, 200, who(r.user), { 'Set-Cookie': r.cookie(secure) });
    }
    if (route === 'setup/check' && post) return json(res, 200, await checkInvite(String((await body(req)).token ?? '')));
    if (route === 'setup' && post) {
      const b = await body(req), r = await acceptInvite(String(b.token ?? ''), String(b.password ?? ''));
      return json(res, 200, who(r.user), { 'Set-Cookie': r.cookie(secure) });
    }
    if (route === 'logout' && post) return json(res, 200, { ok: true }, { 'Set-Cookie': clearTechCookie(secure) });

    /* ---- daily goal board (office): estimator sign-in; settings and days off for admins ---- */
    if (route === 'board' || route.startsWith('board/')) {
      const boss = currentUser(req);
      if (!boss) throw fail(401, 'Sign in to the estimator first.');
      // Profit, wages and overhead are for admins only.
      const view = (b: Row) => (boss.admin ? b : { ...b, profit: undefined });
      if (route === 'board' && get) return json(res, 200, { board: view(await goal.board()), admin: boss.admin === true });
      if (!boss.admin) throw fail(403, 'Only admins can change the goal.');
      if (route === 'board/settings' && get) return json(res, 200, { settings: await goal.getSettings() });
      const b = await body(req); // a GET has no body, so only changes read one
      if (route === 'board/settings' && post) return json(res, 200, { settings: await goal.saveSettings(b) });
      if (route === 'board/off' && post) { await goal.setOff(String(b.date ?? ''), id(b.techId), b.off === true); return json(res, 200, { board: await goal.board() }); }
      throw fail(404, 'Not found');
    }

    /* ---- advisors only: uses the estimator's own sign-in ---- */
    if (route === 'bay' || route.startsWith('bay/')) {
      const boss = currentUser(req);
      if (!boss) throw fail(401, 'Sign in to the estimator first.');
      if (route.startsWith('bay/team')) {
        if (!boss.admin) throw fail(403, 'Only admins can manage technician logins.');
        if (route === 'bay/team' && get) return json(res, 200, { team: await listTeam() });
        const shopId = id((await body(req)).id);
        if (route === 'bay/team/invite' && post) return json(res, 200, { path: `/tech#/setup/${await invite(shopId)}` });
        if (route === 'bay/team/remove' && post) { await removeAccount(shopId); return json(res, 200, { ok: true }); }
        throw fail(404, 'Not found');
      }
      const s = await load(), all = Object.values(s.findings);
      if (route === 'bay/count' && get) return json(res, 200, { count: new Set(all.filter((f) => !f.done && !['waiting', 'pricing', 'already'].includes(f.state)).map((f) => f.orderId)).size });
      if (route === 'bay' && get) {
        const photos = Object.values(s.photos);
        const recent = all.filter((f) => !f.done || Date.now() - f.at < 14 * 86400_000).sort((a, b) => b.at - a.at).slice(0, 300);
        // Findings saved before customer names were kept: look the name up once per order (3 at a time) and keep it.
        const missing = [...new Set(recent.filter((f) => f.customer === undefined).map((f) => f.orderId))];
        for (let i = 0; i < missing.length; i += 3) {
          await Promise.all(missing.slice(i, i + 3).map(async (oid) => {
            const name = await getOrder(oid).then(customerName).catch(() => undefined);
            if (name !== undefined) for (const f of all) if (f.orderId === oid) f.customer = name;
          }));
        }
        if (missing.length) await save();
        return json(res, 200, { admin: boss.admin, findings: recent.map((f) => ({ ...f, photos: photos.filter((x) => x.itemId === f.itemId).map((x) => x.id) })) });
      }
      const b = await body(req);
      if (route === 'bay/show' && post) { await showJob(id(b.serviceId)); return json(res, 200, { ok: true }); }
      if (route === 'bay/retry' && post) { await retry(String(b.key)); return json(res, 200, { ok: true }); }
      if (route === 'bay/done' && post) { const o = id(b.orderId); for (const f of all) if (f.orderId === o && !['waiting', 'pricing'].includes(f.state)) f.done = true; await save(); return json(res, 200, { ok: true }); }
      throw fail(404, 'Not found');
    }

    const user = await techUser(req);
    if (!user) throw fail(401, 'Please sign in.');
    if (route === 'me' && get) return json(res, 200, who(user));
    if (user.mustChange) { // the starter password opens nothing else
      if (route !== 'password' || !post) throw fail(403, 'Choose your own password first.');
      const r = await choosePassword(user, String((await body(req)).password ?? ''));
      return json(res, 200, who(r.user), { 'Set-Cookie': r.cookie(secure) });
    }
    if (route === 'recalls' && get) {
      const j = await job(id(url.searchParams.get('orderId')), user);
      return json(res, 200, { vehicle: j.vehicle, source: 'NHTSA (US)', recalls: await recallsFor(Number(j.year), String(j.make ?? ''), String(j.model ?? '')) });
    }
    if (route === 'wiring' && get) {
      const j = await job(id(url.searchParams.get('orderId')), user), s = (j.services as Row[]).find((x) => x.id === url.searchParams.get('serviceId'));
      if (!s) throw fail(404, 'That job is gone from the order.');
      return json(res, 200, { vehicle: j.vehicle, job: s.name, ...(await wiringFor({ vin: String(j.vin ?? ''), vehicle: String(j.vehicle ?? ''), job: String(s.name ?? '') })) });
    }
    if (route === 'today' && get) return json(res, 200, await today(user, url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? ''));
    // A tech sees the shop's progress and their own line, not everyone's numbers.
    if (route === 'goal' && get) {
      const g = await goal.board(), mine = (g.techs as Row[]).find((t) => t.id === user.shopId);
      return json(res, 200, { goal: g.goal, done: g.done, hoursLeft: g.hoursLeft, perTech: g.perTech, minPerTech: g.minPerTech, rate: g.rate, mine: mine ?? null });
    }
    if (route === 'clock' && get) return json(res, 200, { clock: await clock.status(user) });
    if (route === 'clock/on' && post) { const b = await body(req); return json(res, 200, await clock.on(user, id(b.orderId), id(b.serviceId), { mode: b.mode ? String(b.mode) : undefined, swap: b.swap === true })); }
    if (route === 'clock/off' && post) { await body(req); return json(res, 200, { clock: await clock.off(user) }); }
    if (route === 'assign' && post) return json(res, 200, await clock.assign(user, id((await body(req)).orderId)));
    if (route === 'recent' && get) return json(res, 200, await recentJobs(url.searchParams.get('week') === 'last' ? 1 : 0));
    if (route === 'search' && get) return json(res, 200, await searchJobs(String(url.searchParams.get('q') ?? '').slice(0, 80)));
    if (route === 'find' && get) return json(res, 200, { id: await findJob(url.searchParams.get('q') ?? '') });
    if (route === 'templates' && get) return json(res, 200, { templates: await listTemplates() });
    if (route === 'job' && get) {
      const o = id(url.searchParams.get('id'));
      const [j, ph, s] = [await job(o, user), await photosFor(o), await load()];
      return json(res, 200, { ...j, photos: ph.map((x) => ({ id: x.id, itemId: x.itemId, mine: x.by === user.name, video: !!x.type?.startsWith('video/') })), videos: mediaReady(), findings: Object.values(s.findings).filter((f) => f.orderId === o).map((f) => ({ itemId: f.itemId, state: f.state })) });
    }
    if ((route.startsWith('photo/') || route.startsWith('media/')) && get) {
      const pid = id(route.slice(route.indexOf('/') + 1)), ph = (await load()).photos[pid];
      if (!ph) throw fail(404, 'Photo not found');
      if (ph.key) { res.writeHead(302, { Location: presign('GET', ph.key, 3600), 'Cache-Control': 'private, max-age=3000' }); res.end(); return true; }
      const data = await readPhoto(pid);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
      res.end(data); return true;
    }
    if (route === 'start' && post) { const b = await body(req); return json(res, 200, await startInspection(id(b.orderId), b.templateId ? id(b.templateId) : undefined, b.another === true)); }
    if (route === 'item' && post) {
      const b = await body(req);
      const r = await saveItem(user, id(b.orderId), id(b.inspectionId), id(b.itemId), b.status == null ? null : String(b.status), String(b.note ?? ''));
      await syncFindings(r.order, r.inspection, user.name);
      return json(res, 200, r.inspection);
    }
    if (route === 'item/new' && post) {
      const b = await body(req);
      const r = await addItem(user, id(b.orderId), id(b.inspectionId), String(b.name ?? ''), String(b.status ?? ''), String(b.note ?? ''));
      await syncFindings(r.order, r.inspection, user.name);
      return json(res, 200, r.inspection);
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
      const pid = id(b.id);
      let ph: Photo;
      if (mediaReady()) {
        const key = keyFor(orderId, pid, 'image/jpeg');
        if (!(await load()).photos[pid]) await putObject(key, bytes, bytes.length, 'image/jpeg');
        ph = await addStored({ id: pid, orderId, itemId, by: user.name, size: bytes.length, type: 'image/jpeg', key });
      } else ph = await addPhoto({ id: pid, orderId, itemId, by: user.name }, bytes);
      await linkItem(req, user, orderId, itemId);
      return json(res, 200, { id: ph.id });
    }
    if (route === 'media' && post) {
      // A video, sent as-is (not JSON) and passed straight on to the bucket.
      if (!mediaReady()) throw fail(503, "Video storage isn't set up yet. Tell the office.");
      const orderId = id(url.searchParams.get('orderId')), itemId = id(url.searchParams.get('itemId')), pid = id(url.searchParams.get('id'));
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const size = Number(req.headers['content-length']);
      if (!VIDEO_TYPES.includes(type)) throw fail(415, 'That video type can’t be saved. Record it with the phone camera.');
      if (!Number.isFinite(size) || size < 1000) throw fail(400, 'That video is empty.');
      if (size > MAX_VIDEO) throw fail(413, 'That video is too long. Keep clips under about 2 minutes.');
      const ins = await getInspections(await editable(orderId));
      if (!ins.some((i) => (i.items as Row[]).some((x) => x.id === itemId))) throw fail(404, 'That inspection item is gone.');
      if (!(await load()).photos[pid]) {
        const key = keyFor(orderId, pid, type);
        await putObject(key, req, size, type);
        await addStored({ id: pid, orderId, itemId, by: user.name, size, type, key });
      } else req.resume();
      await linkItem(req, user, orderId, itemId);
      return json(res, 200, { id: pid });
    }
    if (route === 'dash' && post) {
      const b = await body(req, 4_000_000), orderId = id(b.orderId);
      const bytes = Buffer.from(String(b.data ?? ''), 'base64');
      if (bytes.length < 100 || bytes.length > 2_500_000 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw fail(400, 'That photo could not be read.');
      await editable(orderId);
      // Keep the dash photo with the job (shown to the advisor with the job's photos).
      const ph = await addPhoto({ id: id(b.id), orderId, itemId: orderId, by: user.name }, bytes);
      return json(res, 200, { photoId: ph.id, ...(await readDash(bytes.toString('base64'))) });
    }
    if (route === 'guide' && get) {
      const o = await job(id(url.searchParams.get('orderId')), user);
      const svc = (o.services as Row[]).find((x) => x.id === url.searchParams.get('serviceId'));
      if (!svc) throw fail(404, 'That job is not on this RO any more.');
      return json(res, 200, await guideFor({ vehicle: String(o.vehicle), vin: String(o.vin ?? ''), job: String(svc.name), note: String(svc.note ?? ''), fresh: url.searchParams.get('fresh') === '1' }));
    }
    if (route === 'model' && get) {
      const o = await job(id(url.searchParams.get('orderId')), user);
      const svc = (o.services as Row[]).find((x) => x.id === url.searchParams.get('serviceId'));
      if (!svc) throw fail(404, 'That job is not on this RO any more.');
      const g = await guideFor({ vehicle: String(o.vehicle), vin: String(o.vin ?? ''), job: String(svc.name), note: String(svc.note ?? '') });
      // One 3D walkthrough per vehicle and job (never shared between vehicles: it follows that car's own guide).
      // Common parts come from the shared part library, in the design variant this car's confirmed layout calls for.
      // 'cad4|' = model style version: bump it when the style changes.
      return json(res, 200, await modelFor('cad4|' + String(g.key), g));
    }
    if (route === 'mileage' && post) {
      const b = await body(req), unit = b.unit === 'mi' ? 'mi' : 'km';
      return json(res, 200, await saveMileage(id(b.orderId), Math.round(Number(b.mileage)), unit));
    }
    if (route === 'photo/delete' && post) {
      const pid = id((await body(req)).id), ph = (await load()).photos[pid];
      if (ph && ph.by !== user.name && user.role !== 'advisor') throw fail(403, 'Only the person who took it can remove it.');
      if (ph?.key) await deleteObject(ph.key);
      if (ph) await removePhoto(pid);
      return json(res, 200, { ok: true });
    }
    throw fail(404, 'Not found');
  } catch (e) {
    const status = (e as { status?: number }).status ?? 502;
    if (!res.headersSent) json(res, status, { error: (e as Error).message, code: (e as { code?: unknown }).code }); else res.end();
    return true;
  }
}

/* ---- photo and video links for Shopmonkey ---- */

/** Give the item its link (once) and make sure its Shopmonkey note carries it. A failed note write
 *  doesn't lose the upload: the next save of that item adds the link. */
async function linkItem(req: IncomingMessage, user: TechUser, orderId: string, itemId: string): Promise<void> {
  try {
    const o = await getOrder(orderId);
    const ins = (await getInspections(o)).find((i) => (i.items as Row[]).some((x) => x.id === itemId));
    const item = (ins?.items as Row[] | undefined)?.find((x) => x.id === itemId);
    if (!ins || !item) return;
    let link = await linkFor(itemId);
    if (!link) {
      const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
      const base = `${isSecure(req) || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'https' : 'http'}://${host}`;
      const j = await job(orderId, user).catch(() => ({} as Row));
      link = await setLink({ token: newToken(), orderId, itemId, item: String(item.name ?? 'Inspection item'), vehicle: String(j.vehicle ?? ''), base, at: Date.now() });
    }
    if (String(item.message ?? '').includes(linkUrl(link))) return;
    await saveItem(user, orderId, String(ins.id), itemId, null, String(item.message ?? ''));
  } catch (e) {
    process.stderr.write(`media link: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** /tech/m/<token>: every photo and video for one inspection item. /tech/m/<token>/<id>: one file. */
async function mediaPage(res: ServerResponse, rest: string): Promise<true> {
  const [token, file] = rest.split('/');
  const link = /^[A-Za-z0-9_-]{16,}$/.test(token ?? '') ? await linkByToken(token) : undefined;
  if (!link) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('This link has expired or is wrong.'); return true; }
  const all = (await photosFor(link.orderId)).filter((x) => x.itemId === link.itemId);
  if (file) {
    const ph = all.find((x) => x.id === file);
    if (!ph) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('That photo was removed.'); return true; }
    if (ph.key) { res.writeHead(302, { Location: presign('GET', ph.key, 3600), 'Cache-Control': 'private, max-age=3000', 'Referrer-Policy': 'no-referrer' }); res.end(); return true; }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    res.end(await readPhoto(ph.id)); return true;
  }
  const items = all.map((x) => {
    const src = `/tech/m/${link.token}/${x.id}`;
    return x.type?.startsWith('video/')
      ? `<figure><video controls playsinline preload="metadata" src="${src}"></video><figcaption><a href="${src}" download>Download video</a></figcaption></figure>`
      : `<figure><a href="${src}"><img src="${src}" alt="Photo of ${esc(link.item)}" loading="lazy"></a></figure>`;
  }).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(link.item)} | TJ Auto Group</title>
<style>:root{color-scheme:dark}body{margin:0;background:#0c0d0f;color:#ecedef;font:16px/1.5 Inter,system-ui,sans-serif}
main{max-width:880px;margin:0 auto;padding:24px 16px 60px}header{display:flex;align-items:center;gap:14px;margin-bottom:18px}
header img{height:44px}h1{font-size:22px;font-weight:600;margin:0}p{color:#8b8f98;margin:2px 0 0}
figure{margin:0 0 16px}img,video{display:block;width:100%;border-radius:10px;background:#141518}
figcaption{margin-top:6px;font-size:14px}a{color:#ecedef}.none{padding:28px;border:1px dashed #24262b;border-radius:10px;color:#8b8f98}</style></head>
<body><main><header><img src="/tech/logo.png" alt="TJ Auto Group"><div><h1>${esc(link.item)}</h1><p>${esc(link.vehicle || 'Inspection photos')}</p></div></header>
${items || '<div class="none">No photos or video for this item yet.</div>'}
<p style="margin-top:24px">TJ Auto Group, Richmond BC</p></main></body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; img-src 'self' ${mediaOrigin()}; media-src 'self' ${mediaOrigin()}; style-src 'unsafe-inline'; base-uri 'none'` });
  res.end(html); return true;
}
