// Inspection photos and videos: stored in the bucket, linked from the Shopmonkey inspection note.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fakeWorld, ID } from './tech-fake.js';
import { handleTech } from '../tech/routes.js';
import { handleWeb } from '../web/routes.js';
import { _resetAuth } from '../tech/auth.js';
import { _reset, load } from '../tech/store.js';
import { _clear, refreshPhotoLinks } from '../tech/shop.js';
import { _setHistory } from '../tools/history.js';
import { _resetKnowledge } from '../tools/knowledge.js';
import { _resetLibrary } from '../tools/library.js';
import { linkLabel, presign, stripLink, withLink } from '../tech/media.js';

type Row = Record<string, any>;
const MEDIA_ENV = ['MEDIA_ENDPOINT', 'MEDIA_BUCKET', 'MEDIA_REGION', 'MEDIA_KEY_ID', 'MEDIA_SECRET', 'MEDIA_PATH_STYLE'];

it('signs bucket links the way S3 checks them (AWS published example)', () => {
  Object.assign(process.env, { MEDIA_ENDPOINT: 'https://s3.amazonaws.com', MEDIA_BUCKET: 'examplebucket', MEDIA_REGION: 'us-east-1', MEDIA_KEY_ID: 'AKIAIOSFODNN7EXAMPLE', MEDIA_SECRET: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' });
  const u = presign('GET', 'test.txt', 86400, new Date('2013-05-24T00:00:00Z'));
  assert.ok(u.startsWith('https://examplebucket.s3.amazonaws.com/test.txt?'));
  assert.ok(u.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'));
  for (const k of MEDIA_ENV) delete process.env[k];
});

it('keeps the tech’s words and the labelled link apart in a note', () => {
  const url = 'https://tj.example/tech/m/AbCdEfGhIjKlMnOpQrStUv';
  assert.equal(linkLabel('Tires', 3, 0), 'See pictures of tires');
  assert.equal(linkLabel('Front brakes', 0, 1), 'See video of front brakes');
  assert.equal(linkLabel('Battery', 2, 1), 'See pictures and video of battery');
  assert.equal(linkLabel('CV axles', 1, 0), 'See pictures of CV axles', 'acronyms keep their capitals');
  assert.equal(withLink('Pads at 2 mm', url, 'See pictures of tires'), `Pads at 2 mm\n\nSee pictures of tires: ${url}`);
  assert.equal(withLink(withLink('Pads at 2 mm', url, 'See pictures of tires'), url, 'See pictures and video of tires'), `Pads at 2 mm\n\nSee pictures and video of tires: ${url}`, 'never doubled, label updated');
  assert.equal(stripLink(`Pads at 2 mm\n\nSee video of front brakes: ${url}`), 'Pads at 2 mm');
  assert.equal(stripLink(`Tires have good tread. Photos and video: ${url}`), 'Tires have good tread.', 'links written the old way still come off');
  assert.equal(stripLink(`Ok\n\n[See pictures of tires](${url})`), 'Ok');
  assert.equal(stripLink(`Ok\n\n<a href="${url}">See pictures of tires</a>`), 'Ok');
  process.env.MEDIA_LINK_STYLE = 'markdown';
  assert.equal(withLink('', url, 'See pictures of tires'), `[See pictures of tires](${url})`);
  delete process.env.MEDIA_LINK_STYLE;
});

describe('inspection photos and videos', () => {
  let f: ReturnType<typeof fakeWorld>, server: Server, bucket: Server, base: string, kamal: string;
  const objects = new Map<string, { type: string; body: Buffer }>();
  const send = async (p: string, body?: unknown, cookie = kamal) => { const r = await f.real(base + p, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) }); return { status: r.status, body: (await r.json().catch(() => ({}))) as Row }; };
  const join = async (id: string) => {
    const admin = (await f.real(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'tj', password: 'pw2' }) })).headers.get('set-cookie')!.split(';')[0];
    const token = ((await send('/tech/api/bay/team/invite', { id }, admin)).body.path as string).split('/setup/')[1];
    return (await f.real(base + '/tech/api/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, password: 'good-pass' }) })).headers.get('set-cookie')!.split(';')[0];
  };
  const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(400)]).toString('base64');

  beforeEach(async () => {
    objects.clear();
    // A stand-in for the Railway bucket: only accepts signed requests.
    bucket = createServer(async (q, s) => {
      const u = new URL(q.url!, 'http://x'), key = decodeURIComponent(u.pathname);
      if (!u.searchParams.get('X-Amz-Signature')) { s.writeHead(403); s.end(); return; }
      if (q.method === 'PUT') { const c: Buffer[] = []; for await (const x of q) c.push(x as Buffer); objects.set(key, { type: String(q.headers['content-type']), body: Buffer.concat(c) }); s.writeHead(200); s.end(); return; }
      if (q.method === 'DELETE') { objects.delete(key); s.writeHead(204); s.end(); return; }
      const o = objects.get(key); if (!o) { s.writeHead(404); s.end(); return; }
      s.writeHead(200, { 'content-type': o.type }); s.end(o.body);
    });
    await new Promise<void>((r) => bucket.listen(0, r));
    Object.assign(process.env, {
      SHOPMONKEY_API_KEY: 'k', ANTHROPIC_API_KEY: 'a', TECH_PRICE_DELAY_MS: '0', DATA_DIR: mkdtempSync(path.join(tmpdir(), 'media-')), APP_USERS: 'sam:pw1,tj:pw2:admin',
      MEDIA_ENDPOINT: `http://127.0.0.1:${(bucket.address() as { port: number }).port}`, MEDIA_BUCKET: 'tj-media', MEDIA_KEY_ID: 'key', MEDIA_SECRET: 'secret', MEDIA_PATH_STYLE: '1',
    });
    f = fakeWorld(); _reset(); _resetAuth(); _clear(); _setHistory([]); _resetKnowledge([]); _resetLibrary([]);
    server = createServer(async (q, s) => { if (await handleTech(q, s)) return; if (!(await handleWeb(q, s))) { s.writeHead(404); s.end(); } });
    await new Promise<void>((r) => server.listen(0, r)); base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    kamal = await join(ID.kamal);
  });
  afterEach(async () => {
    f.restore(); await new Promise((r) => server.close(r)); await new Promise((r) => bucket.close(r));
    for (const k of ['SHOPMONKEY_API_KEY', 'ANTHROPIC_API_KEY', 'TECH_PRICE_DELAY_MS', 'DATA_DIR', 'APP_USERS', ...MEDIA_ENV]) delete process.env[k];
  });

  it('puts photos and videos in the bucket and one link in the Shopmonkey note that the tech never loses', async () => {
    const ins = (await send('/tech/api/start', { orderId: ID.open, templateId: ID.tpl })).body;
    const item = ins.items[0];
    await send('/tech/api/item', { orderId: ID.open, inspectionId: ins.id, itemId: item.id, status: 'Red', note: 'Pads at 2 mm' });

    const pid = randomUUID();
    assert.equal((await send('/tech/api/photo', { id: pid, orderId: ID.open, itemId: item.id, data: jpeg() })).status, 200);
    assert.ok(objects.has(`/tj-media/orders/${ID.open}/${pid}.jpg`), 'photo is in the bucket');

    const vid = randomUUID(), video = Buffer.alloc(5000, 7);
    const up = await f.real(`${base}/tech/api/media?id=${vid}&orderId=${ID.open}&itemId=${item.id}`, { method: 'POST', headers: { 'content-type': 'video/quicktime', cookie: kamal }, body: new Uint8Array(video) });
    assert.equal(up.status, 200, await up.text());
    assert.equal(objects.get(`/tj-media/orders/${ID.open}/${vid}.mov`)?.body.length, 5000, 'video went to the bucket whole');

    const sm = f.inspections[0].items.find((x: Row) => x.id === item.id);
    const m = String(sm.message).match(/^Pads at 2 mm\n\nSee pictures and video of (?:\S.*): (http:\/\/127\.0\.0\.1:\d+\/tech\/m\/[A-Za-z0-9_-]{22})$/);
    assert.ok(m, `Shopmonkey note carries the link: ${sm.message}`);
    const url = m[1];

    // The tech sees only their words, and editing the note keeps the link.
    const job = (await send(`/tech/api/job?id=${ID.open}`)).body;
    assert.equal(job.inspections[0].items[0].note, 'Pads at 2 mm');
    assert.deepEqual(job.photos.map((x: Row) => x.video), [false, true]);
    await send('/tech/api/item', { orderId: ID.open, inspectionId: ins.id, itemId: item.id, status: 'Red', note: 'Pads at 2 mm, rotor scored' });
    assert.match(sm.message, new RegExp(`^Pads at 2 mm, rotor scored\\n\\nSee pictures and video of .+: ${url}$`));

    // Anyone with the link sees the photos and video, with no sign-in and no customer details.
    const page = await f.real(url); const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /<video controls/); assert.match(html, /<img src="\/tech\/m\//);
    assert.match(html, /<h1>[^<]+<\/h1><span class="chip bad">Failed<\/span>/, 'the item, its result and counts head the page');
    assert.match(html, /Photo 1<\/b>/); assert.match(html, /Video 1<\/b>/); assert.match(html, /RO 1042/);
    assert.doesNotMatch(html, /Secretname|6045550199|secret\.test/);
    const file = await f.real(`${url}/${vid}`, { redirect: 'manual' });
    assert.equal(file.status, 302);
    assert.equal((await f.real(file.headers.get('location')!)).headers.get('content-type'), 'video/quicktime');
    assert.equal((await f.real(`${base}/tech/m/not-a-real-token-at-all`)).status, 404);

    // Links written the old way are reworded once, without touching the item's result.
    sm.message = `Pads at 2 mm, rotor scored Photos and video: ${url}`; const status = sm.status;
    const r1 = await refreshPhotoLinks();
    assert.equal(r1.updated, 1);
    assert.match(sm.message, new RegExp(`^Pads at 2 mm, rotor scored\\n\\nSee pictures and video of .+: ${url}$`));
    assert.equal(sm.status, status);
    sm.message = 'Photos and video: ' + url;
    assert.equal((await refreshPhotoLinks()).updated, 0, 'only runs once');

    // Signed-in staff open files through the tech tool too; deleting removes it from the bucket.
    assert.equal((await f.real(`${base}/tech/api/media/${vid}`, { headers: { cookie: kamal }, redirect: 'manual' })).status, 302);
    assert.equal((await f.real(`${base}/tech/api/media/${vid}`, { redirect: 'manual' })).status, 401);
    assert.equal((await send('/tech/api/photo/delete', { id: vid })).status, 200);
    assert.ok(!objects.has(`/tj-media/orders/${ID.open}/${vid}.mov`));
    assert.equal(Object.keys((await load()).photos).length, 1);
  });

  it('refuses what is not a video, and paid invoices', async () => {
    const ins = (await send('/tech/api/start', { orderId: ID.open, templateId: ID.tpl })).body;
    const post = (q: string, type: string, body: Buffer) => f.real(`${base}/tech/api/media?${q}`, { method: 'POST', headers: { 'content-type': type, cookie: kamal }, body: new Uint8Array(body) });
    const q = `id=${randomUUID()}&orderId=${ID.open}&itemId=${ins.items[0].id}`;
    assert.equal((await post(q, 'text/html', Buffer.alloc(5000))).status, 415);
    assert.equal((await post(q, 'video/mp4', Buffer.alloc(10))).status, 400);
    assert.equal((await post(`id=${randomUUID()}&orderId=${ID.paid}&itemId=${ins.items[0].id}`, 'video/mp4', Buffer.alloc(5000))).status, 409);
    assert.equal(objects.size, 0);
  });
});
