import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fakeWorld, ID, SVC, SVC1 } from './tech-fake.js';
import { handleTech } from '../tech/routes.js';
import { handleWeb } from '../web/routes.js';
import { _resetAuth, team } from '../tech/auth.js';
import { _reset, load, save } from '../tech/store.js';
import { _clear } from '../tech/shop.js';
import { _resetGoal } from '../tech/goal.js';
import { tick, startQueue, checkJob, plainJob, pricingRules } from '../tech/price.js';
import { _setHistory } from '../tools/history.js';
import { _resetKnowledge } from '../tools/knowledge.js';
import { _resetLibrary } from '../tools/library.js';

type Row = Record<string, any>;
describe('technician tool', () => {
  let f: ReturnType<typeof fakeWorld>, server: Server, base: string, kamal: string, advisor: string, admin: string;
  const send = async (p: string, body?: unknown, cookie = kamal) => { const r = await f.real(base + p, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) }); return { status: r.status, body: (await r.json().catch(() => ({}))) as Row, headers: r.headers }; };
  const link = async (id: string) => (await send('/tech/api/bay/team/invite', { id }, admin)).body.path.split('/setup/')[1] as string;
  const join = async (id: string) => (await send('/tech/api/setup', { token: await link(id), password: 'good-pass' }, '')).headers.get('set-cookie')!.split(';')[0];
  const day = () => { const a = new Date(Date.now() - 6 * 3600e3), b = new Date(Date.now() + 6 * 3600e3); return `from=${a.toISOString()}&to=${b.toISOString()}`; };
  const start = async (order = ID.open) => (await send('/tech/api/start', { orderId: order, templateId: ID.tpl })).body;
  const set = (i: Row, n: number, status: string, note = '') => send('/tech/api/item', { orderId: ID.open, inspectionId: i.id, itemId: i.items[n].id, status, note });

  beforeEach(async () => {
    Object.assign(process.env, { SHOPMONKEY_API_KEY: 'k', ANTHROPIC_API_KEY: 'a', TECH_PRICE_DELAY_MS: '0', DATA_DIR: mkdtempSync(path.join(tmpdir(), 'tech-')), APP_USERS: 'sam:pw1,tj:pw2:admin' });
    delete process.env.TECH_HIDE_NEW_JOBS;
    f = fakeWorld(); _reset(); _resetAuth(); _clear(); _setHistory([]); _resetKnowledge([]); _resetLibrary([]);
    server = createServer(async (q, s) => { if (await handleTech(q, s)) return; if (!(await handleWeb(q, s))) { s.writeHead(404); s.end(); } });
    await new Promise<void>((r) => server.listen(0, r)); base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    advisor = (await send('/api/login', { username: 'sam', password: 'pw1' }, '')).headers.get('set-cookie')!.split(';')[0];
    admin = (await send('/api/login', { username: 'tj', password: 'pw2' }, '')).headers.get('set-cookie')!.split(';')[0];
    kamal = await join(ID.kamal);
  });
  afterEach(async () => { f.restore(); await new Promise((r) => server.close(r)); for (const k of ['SHOPMONKEY_API_KEY', 'ANTHROPIC_API_KEY', 'TECH_PRICE_DELAY_MS', 'DATA_DIR', 'APP_USERS']) delete process.env[k]; });

  it('makes logins only for active Shopmonkey technicians, only by admins, with links that work once', async () => {
    assert.equal((await send('/tech/api/bay/team', undefined, advisor)).status, 403); assert.equal((await send('/tech/api/bay/team/invite', { id: ID.mike }, kamal)).status, 401);
    const t = (await send('/tech/api/bay/team', undefined, admin)).body.team as Row[]; assert.deepEqual(t.map((x) => [x.name, x.state]), [['Kamal Rana', 'ready'], ['Mike M', 'none']]);
    assert.equal((await send('/tech/api/bay/team/invite', { id: '30000000-0000-4000-8000-000000000009' }, admin)).status, 404);
    const old = await link(ID.mike), token = await link(ID.mike);
    assert.equal((await send('/tech/api/setup/check', { token: old }, '')).status, 410, 'a new link cancels the old one');
    assert.deepEqual((await send('/tech/api/setup/check', { token }, '')).body, { name: 'Mike M', email: 'mike@shop.test' });
    assert.equal((await send('/tech/api/setup', { token, password: 'short' }, '')).status, 400); assert.equal((await send('/tech/api/setup', { token, password: 'long-enough' }, '')).status, 200); assert.equal((await send('/tech/api/setup', { token, password: 'long-enough' }, '')).status, 410);
    assert.equal((await send('/tech/api/login', { email: 'Mike@shop.test', password: 'long-enough' }, '')).body.linked, true);
  });
  it('keeps the two sign-ins apart, and follows Shopmonkey when someone is turned off', async () => {
    assert.equal((await send('/tech/api/me', undefined, '')).status, 401); assert.equal((await send('/tech/api/me')).status, 200);
    for (const p of ['/api/me', '/api/estimates', '/api/kb', '/tech/api/bay', '/tech/api/bay/team']) assert.equal((await send(p)).status, 401, `${p} must refuse a technician`);
    assert.equal((await send('/api/me', undefined, kamal.replace('tt_session', 'ed_session'))).status, 401); assert.equal((await send('/tech/api/me', undefined, advisor.replace('ed_session', 'tt_session'))).status, 401);
    assert.equal((await send('/tech/api/me', undefined, advisor)).body.role, 'advisor');
    const again = await join(ID.kamal); assert.equal((await send('/tech/api/me')).status, 401, 'a new password signs out the old phone'); assert.equal((await send('/tech/api/me', undefined, again)).status, 200);
    f.users.find((u) => u.id === ID.kamal)!.active = false; _resetAuth(); await team();
    assert.equal((await send('/tech/api/me', undefined, again)).status, 401); assert.equal((await send('/tech/api/login', { email: 'kamal@shop.test', password: 'good-pass' }, '')).status, 403);
  });
  it('locks one person out after 8 wrong passwords, not the whole shop', async () => {
    await join(ID.mike); for (let i = 0; i < 8; i++) await send('/tech/api/login', { email: 'mike@shop.test', password: 'x' }, '');
    assert.equal((await send('/tech/api/login', { email: 'mike@shop.test', password: 'good-pass' }, '')).status, 429);
    assert.equal((await send('/tech/api/login', { email: 'kamal@shop.test', password: 'good-pass' }, '')).status, 200);
  });
  it('clocks on to one repair, assigns it, and only ever runs one clock', async () => {
    const mike = await join(ID.mike), on = (orderId: string, serviceId: string, extra = {}, who = mike) => send('/tech/api/clock/on', { orderId, serviceId, ...extra }, who);
    assert.equal((await on(ID.other, SVC, {}, advisor)).status, 403);
    const [a, b] = await Promise.all([on(ID.other, SVC), on(ID.other, SVC)]); assert.equal(a.status, 200); assert.equal(b.status, 200); assert.equal(f.clock.length, 1, 'a double tap is one entry');
    assert.deepEqual([f.clock[0].activity, f.clock[0].laborId, f.clock[0].technicianId], ['Labor', 'l2', ID.mike]); assert.equal(f.services[ID.other][0].labors[0].technicianId, ID.mike);
    assert.equal((await on(ID.open, SVC1)).body.code, 'assigned'); assert.equal((await on(ID.open, SVC1, { mode: 'help' })).body.code, 'active'); assert.equal(f.clock.filter((t) => t.inProgress).length, 1);
    assert.equal((await on(ID.open, SVC1, { mode: 'help', swap: true })).status, 200); assert.equal(f.clock.filter((t) => t.inProgress).length, 1); assert.equal(f.services[ID.open][0].labors[0].technicianId, ID.kamal, 'helping leaves the assignment alone');
    assert.equal((await send('/tech/api/clock', undefined, mike)).body.clock.number, '1042');
    await send('/tech/api/clock/off', {}, mike); assert.equal((await send('/tech/api/clock', undefined, mike)).body.clock, null);
    assert.equal((await on(ID.paid, SVC)).status, 409, 'nothing on a paid invoice');
  });
  it('falls back to the whole job if Shopmonkey refuses the detailed entry', async () => {
    f.w.noService = true; assert.equal((await send('/tech/api/clock/on', { orderId: ID.open, serviceId: SVC1 })).status, 200); assert.equal(f.clock[0].activity, 'Order'); assert.equal(f.clock[0].orderId, ID.open);
  });
  it('assigns only what nobody has', async () => {
    assert.equal((await send('/tech/api/assign', { orderId: ID.other })).body.assigned, 1); assert.equal(f.services[ID.other][0].labors[0].technicianId, ID.kamal); assert.equal((await send('/tech/api/assign', { orderId: ID.other })).status, 409);
  });
  it('lists today, split by technician, with no private customer details', async () => {
    const r = await send('/tech/api/today?' + day()); const t = JSON.stringify(r.body);
    assert.deepEqual(r.body.mine.map((x: Row) => x.number), ['1042']); assert.deepEqual(r.body.open.map((x: Row) => x.number), ['1050', '']); assert.equal(r.body.open[1].vehicle, '2015 Ford Focus'); assert.deepEqual(f.w.log.filter((x) => /order|workflow/.test(x)), [], 'the calendar is the only thing read'); assert.equal(r.body.open[0].title, 'Tire swap');
    const j = JSON.stringify((await send('/tech/api/job?id=' + ID.open)).body);
    for (const x of [t, j]) { assert.ok(!/Secretname|6045550199|secret\.test/.test(x), 'no last name, phone or email'); }
    assert.match(j, /Priya/);
  });
  it('starts one inspection even on a double tap, and does not count template defaults as checked', async () => {
    const [a, b] = await Promise.all([start(), start()]); assert.equal(a.id, b.id); assert.equal(f.inspections.length, 1);
    assert.deepEqual(a.items.map((x: Row) => x.status), [null, null, null, null]);
  });
  it('daily goal: shop goal from techs working, booked and done labour, each tech only sees their own line', async () => {
    _resetGoal();
    let r = await send('/tech/api/board', undefined, admin); const b = r.body.board;
    assert.equal(r.status, 200); assert.equal(b.techsWorking, 2); assert.equal(b.goal, 2000); assert.equal(b.goalHours, 11.11);
    assert.equal(b.done, 0); assert.equal(b.booked, 2.5); assert.equal(b.unassigned, 1); assert.equal(b.toBook, 8.61);
    // Kamal finishes his brake job today: it moves from booked to done, at its own rate.
    Object.assign(f.services[ID.open][0].labors[0], { completed: true, completedDate: new Date().toISOString(), rateCents: 18000 });
    _resetGoal(); r = await send('/tech/api/board', undefined, admin);
    const k = r.body.board.techs.find((t: Row) => t.id === ID.kamal);
    assert.equal(r.body.board.done, 270); assert.equal(k.done, 270); assert.equal(k.pct, 27); assert.equal(r.body.board.booked, 1);
    // The office sees who forgot to clock on, and who is on the clock.
    assert.equal(k.clock, null);
    assert.equal((await send('/tech/api/clock/on', { orderId: ID.open, serviceId: SVC1 })).status, 200);
    _resetGoal(); const k2 = (await send('/tech/api/board', undefined, admin)).body.board.techs.find((t: Row) => t.id === ID.kamal);
    assert.equal(k2.clock.number, '1042'); assert.ok(k2.clock.since);
    await send('/tech/api/clock/off', {});
    // Mike is off today: the goal drops to one tech.
    r = await send('/tech/api/board/off', { date: r.body.board.date, techId: ID.mike, off: true }, admin);
    assert.equal(r.body.board.techsWorking, 1); assert.equal(r.body.board.goal, 1000);
    assert.equal((await send('/tech/api/board/off', { date: r.body.board.date, techId: ID.mike, off: false }, advisor)).status, 403, 'only admins change it');
    // The tech's own view: the shop's numbers and their line, nobody else's.
    const mine = (await send('/tech/api/goal')).body;
    assert.equal(mine.mine.done, 270); assert.equal(mine.techs, undefined); assert.equal(mine.goal, 1000);
    assert.equal((await send('/tech/api/board')).status, 401, 'a tech login cannot open the office board');
  });
  it('daily profit uses Shopmonkey\'s numbers on orders invoiced today, minus tech pay and overhead (admins only)', async () => {
    _resetGoal();
    Object.assign(f.orders.find((o) => o.id === ID.open)!, { invoicedDate: new Date().toISOString(), status: 'Invoice', shopSuppliesCents: 2000, totalCostCents: 60000, taxCents: 5000,
      profitability: { labor: { retailCents: 36000, discountCents: 0, wholesaleCents: 9999 }, parts: { retailCents: 20000, discountCents: 0, wholesaleCents: 11000, profitCents: 9000 }, tires: {}, subcontracts: {}, totalDiscountCents: 0, totalProfitCents: 35001 } });
    const day = (await send('/tech/api/board', undefined, admin)).body.board.date;
    await send('/tech/api/board/off', { date: day, techId: ID.mike, off: false }, admin);
    await send('/tech/api/board/settings', { overheadMonthly: 22000, workDays: 22, paidHours: 8, defaultWage: 40, wages: { [ID.mike]: 35 }, profitGoal: 10000 }, admin);
    const read = await send('/tech/api/board/settings', undefined, admin); // the goal page reads them with a plain GET
    assert.equal(read.status, 200, String(read.body.error));
    assert.equal((read.body.settings as Row).overheadMonthly, 22000);
    const P = (await send('/tech/api/board', undefined, admin)).body.board.profit;
    assert.equal(P.invoices, 1); assert.equal(P.labour, 360); assert.equal(P.partsProfit, 90); assert.equal(P.partsSales, 200); assert.equal(P.partsCost, 110); assert.equal(P.partsMargin, 45);
    assert.equal(P.supplies, 20); assert.equal(P.techPay, 8 * 40 + 8 * 35); assert.equal(P.overhead, 1000);
    assert.equal(P.net, 360 + 90 + 20 - 600 - 1000); assert.equal(P.sales, 550);
    // The shop's progress counts labour on today's invoices, for everyone (no profit figures in it).
    const I = (await send('/tech/api/board', undefined, advisor)).body.board.invoiced;
    assert.equal(I.labour, 360); assert.equal(I.invoices, 1); assert.equal(I.hours, 2); assert.equal(I.list[0].number, '1042'); assert.equal(I.list[0].labour, 360);
    assert.equal(I.leftToGoal, 2000 - 360); assert.equal(I.list[0].profit, undefined);
    assert.equal((await send('/tech/api/goal')).body.invoiced, 360);
    assert.equal((await send('/tech/api/board', undefined, advisor)).body.board.profit, undefined, 'advisors do not see profit or wages');
    assert.equal((await send('/tech/api/goal')).body.profit, undefined);
  });
  it('adds another inspection on request, once even on a double tap', async () => {
    await start();
    const [a, b] = await Promise.all([send('/tech/api/start', { orderId: ID.open, another: true }), send('/tech/api/start', { orderId: ID.open, another: true })]);
    assert.equal(a.status, 200); assert.equal(a.body.id, b.body.id); assert.equal(f.inspections.length, 2);
    assert.equal((await send('/tech/api/start', { orderId: ID.open })).body.id !== a.body.id, true, 'a plain start still opens the first one');
  });
  it('never starts a second inspection when Shopmonkey hides the first', async () => {
    await start(); _clear(); f.w.ignoreWhere = true;
    assert.equal((await send('/tech/api/start', { orderId: ID.open })).status, 502); assert.equal(f.inspections.length, 1);
    const j = await send('/tech/api/job?id=' + ID.open); assert.equal(j.status, 200); assert.match(j.body.inspectionProblem, /didn't return it/);
  });
  it('completes only when every item was checked, then adds hidden recommended jobs once (with TECH_HIDE_NEW_JOBS=on)', async () => {
    process.env.TECH_HIDE_NEW_JOBS = 'on';
    const i = await start();
    await set(i, 0, 'Green'); await set(i, 1, 'Red', 'Metal on metal'); const three = await set(i, 2, 'Yellow', 'Link loose');
    assert.equal(three.body.completed, false);
    f.w.jobs = (m) => m.findings.map((x: Row) => x.item === 'Rear brakes' ? { itemIds: [x.itemId], alreadyOnJob: true } : { itemIds: [x.itemId], alreadyOnJob: false, name: 'Sway bar link', note: 'Loose', labor: [{ name: 'Replace link', hours: 1, rateDollars: 180 }], parts: [{ name: 'Link', quantity: 1, retailPriceDollars: 80.18 }] });
    assert.equal((await set(i, 3, 'Green')).body.completed, true); assert.equal(f.inspections[0].completed, true);
    await tick(); await tick();
    const s = f.services[ID.open]; assert.equal(s.length, 2); assert.equal(s[1].recommended, true); assert.equal(s[1].hidden, true); assert.equal(s[1].labors.length, 1); assert.equal(s[1].parts.length, 1);
    const bay = (await send('/tech/api/bay', undefined, advisor)).body.findings as Row[];
    assert.deepEqual(bay.map((x) => x.state).sort(), ['added', 'already']); assert.equal(bay.find((x) => x.state === 'added')!.jobs[0].dollars, 260.18);
    assert.deepEqual(bay.map((x) => x.customer), ['Priya Secretname', 'Priya Secretname'], 'the office sees whose car it is');
    // Findings saved before names were kept get the name looked up and kept.
    for (const x of Object.values((await load()).findings)) delete x.customer;
    assert.equal(((await send('/tech/api/bay', undefined, advisor)).body.findings as Row[])[0].customer, 'Priya Secretname');
    assert.equal(Object.values((await load()).findings)[0].customer, 'Priya Secretname');
    assert.equal((await send('/tech/api/bay/count', undefined, advisor)).body.count, 1);
    const serviceId = bay.find((x) => x.state === 'added')!.jobs[0].serviceId;
    assert.equal((await send('/tech/api/bay/show', { serviceId })).status, 401, 'a technician cannot show it to the customer'); assert.equal(s[1].hidden, true);
    assert.equal((await send('/tech/api/bay/show', { serviceId }, advisor)).status, 200); assert.equal(s[1].hidden, false);
    await send('/tech/api/bay/done', { orderId: ID.open }, advisor); assert.equal((await send('/tech/api/bay/count', undefined, advisor)).body.count, 0);
  });
  it('a corrected tap cancels its recommended job', async () => {
    process.env.TECH_PRICE_DELAY_MS = '100000'; const i = await start();
    await set(i, 0, 'Red'); for (const n of [1, 2, 3]) await set(i, n, 'Green'); assert.equal(Object.keys((await load()).findings).length, 1);
    await set(i, 0, 'Green'); assert.equal(Object.keys((await load()).findings).length, 0);
  });
  it('prices from an unfinished inspection, and prices again when the tech adds more', async () => {
    const i = await start(); f.w.jobs = (m) => m.findings.flatMap((x: Row) => x.technicianNote.split(' and ').map((n: string) => m.alreadyOnOrder.includes(n) ? { itemIds: [x.itemId], alreadyOnJob: true } : { itemIds: [x.itemId], alreadyOnJob: false, name: n, labor: [{ name: n, hours: 1, rateDollars: 180 }] }));
    const names = () => f.services[ID.open].slice(1).map((s) => s.name);
    await set(i, 0, 'Red', 'Pads and Rotors'); await tick(); assert.deepEqual(names(), ['Pads', 'Rotors'], 'two problems in one note are two jobs');
    await set(i, 0, 'Red', 'Pads and Rotors'); await tick(); assert.equal(names().length, 2, 'saving the same thing again adds nothing');
    await set(i, 0, 'Red', 'Pads and Rotors and Caliper'); await tick(); assert.deepEqual(names(), ['Pads', 'Rotors', 'Caliper']);
    const x = Object.values((await load()).findings)[0]; assert.equal(x.state, 'added'); assert.equal(x.jobs!.length, 3);
    await set(i, 0, 'Green', 'Fine after all'); await tick(); assert.equal(Object.values((await load()).findings)[0].reverted, true); assert.equal(names().length, 3, 'the advisor decides what to remove');
  });
  it('turns findings that are not on the inspection into new lines and recommended jobs', async () => {
    const i = await start(); f.w.sort = { results: [], extras: [{ name: 'Oil pan', status: 'Red', note: 'Leaking' }, { name: 'Horn', status: 'Exploded', note: '' }] };
    assert.deepEqual((await send('/tech/api/sort', { orderId: ID.open, inspectionId: i.id, text: 'oil pan leaking' })).body.results, [{ itemId: null, name: 'Oil pan', status: 'Red', note: 'Leaking' }]);
    const add = (name: string, note: string) => send('/tech/api/item/new', { orderId: ID.open, inspectionId: i.id, name, status: 'Red', note });
    assert.equal((await add('Oil pan', 'Leaking')).body.items.length, 5); assert.equal((await add('oil pan ', 'Leaking')).body.items.length, 5, 'sent twice is still one line');
    await tick(); assert.deepEqual(f.services[ID.open].slice(1).map((s) => [s.name, s.recommended, s.hidden]), [['Oil pan repair', true, false]], 'recommended and visible by default');
    assert.equal((await send('/tech/api/item/new', { orderId: ID.paid, inspectionId: i.id, name: 'x', status: 'Red', note: '' })).status, 409);
  });
  it('lets named technicians in once with the starter password, only to choose their own', async () => {
    Object.assign(process.env, { TECH_STARTER_IDS: ID.mike, TECH_STARTER_PASSWORD: '1234', TECH_STARTER_UNTIL: new Date(Date.now() + 3600e3).toISOString() });
    try {
      const login = (email: string, password: string) => send('/tech/api/login', { email, password }, ''), cookie = (r: { headers: Headers }) => r.headers.get('set-cookie')!.split(';')[0];
      assert.equal((await login('kamal@shop.test', '1234')).status, 401, 'not for someone who has a password');
      const r = await login('mike@shop.test', '1234'); assert.equal(r.body.mustChange, true); const c = cookie(r);
      for (const p of ['today?' + day(), 'job?id=' + ID.open, 'clock']) assert.equal((await send('/tech/api/' + p, undefined, c)).status, 403, 'opens nothing');
      for (const bad of ['1234', '123456', '111111', 'password1']) assert.equal((await send('/tech/api/password', { password: bad }, c)).status, 400);
      const own = await send('/tech/api/password', { password: 'torque-88' }, c); assert.equal(own.status, 200); assert.equal((await send('/tech/api/clock', undefined, cookie(own))).status, 200);
      assert.equal((await login('mike@shop.test', '1234')).status, 401, 'the starter password is spent'); assert.equal((await send('/tech/api/me', undefined, c)).status, 401);
      await send('/tech/api/bay/team/remove', { id: ID.mike }, admin); assert.equal((await login('mike@shop.test', '1234')).status, 401, 'removing someone does not bring it back');
    } finally { for (const k of ['TECH_STARTER_IDS', 'TECH_STARTER_PASSWORD', 'TECH_STARTER_UNTIL']) delete process.env[k]; }
  });
  it('changes nothing on a paid invoice', async () => {
    const r = await send('/tech/api/start', { orderId: ID.paid }); assert.equal(r.status, 409); assert.match(r.body.error, /payments/); assert.deepEqual(f.writes(), []);
  });
  it('reports a job that gets paid before pricing, and leaves it alone', async () => {
    const i = await start(); for (const n of [0, 1, 2]) await set(i, n, 'Green'); process.env.TECH_PRICE_DELAY_MS = '100000'; await set(i, 3, 'Red');
    Object.assign(f.orders[0], { status: 'Invoice', paid: true }); for (const x of Object.values((await load()).findings)) x.runAt = 0; await tick();
    assert.equal(Object.values((await load()).findings)[0].state, 'blocked'); assert.equal(f.services[ID.open].length, 1);
  });
  it('refuses incomplete or silly prices', () => {
    const good = { name: 'Job', labor: [{ name: 'x', hours: 1 }], parts: [] }; assert.ok(checkJob(good));
    for (const bad of [{ ...good, labor: [] }, { ...good, labor: [{ name: 'x', hours: 900 }] }, { ...good, labor: [{ name: 'x' }] }, { ...good, parts: [{ name: 'p', quantity: 1, retailPriceDollars: 0 }] }, { ...good, name: ' ' }]) assert.throws(() => checkJob(bad));
    assert.match(pricingRules(), /\$180/); assert.doesNotMatch(pricingRules(), /WORKFLOW FOR AN ESTIMATE/);
  });
  it('puts the shop\'s own invoices first, and searches them without the side', async () => {
    assert.equal(plainJob('Front CV axle replacement (driver side)'), 'Front CV axle replacement'); assert.equal(plainJob("Replace driver's side rear wheel bearing"), 'Replace rear wheel bearing'); assert.equal(plainJob('Left front sway bar link'), 'front sway bar link'); assert.equal(plainJob('Power steering pump'), 'Power steering pump');
    const i = await start(); f.w.jobs = (m) => [{ itemIds: [m.findings[0].itemId], alreadyOnJob: false, name: 'Axle', basis: 'Invoice 4016', labor: [{ name: 'x', hours: 3, rateDollars: 180 }] }];
    await set(i, 0, 'Red', 'Axle'); await tick(); assert.match(String(f.models.at(-1)!.system), /PAST INVOICES COME FIRST/); assert.equal((await send('/tech/api/bay', undefined, advisor)).body.findings[0].jobs[0].basis, 'Invoice 4016');
  });
  it('does not price twice after a restart in the middle', async () => {
    const i = await start(); await set(i, 0, 'Red');
    for (const x of Object.values((await load()).findings)) x.state = 'pricing'; await save(); _reset(); await startQueue(); await tick();
    assert.equal(Object.values((await load()).findings)[0].state, 'failed'); assert.equal(f.services[ID.open].length, 1);
  });
  it('sorts speech without saving, and drops anything not on the inspection', async () => {
    const i = await start(), before = f.writes().length;
    f.w.sort = { results: [{ itemId: i.items[3].id, status: 'Green', note: 'Good' }, { itemId: 'made-up', status: 'Red', note: '' }, { itemId: i.items[0].id, status: 'Exploded', note: '' }], extras: [] };
    const r = await send('/tech/api/sort', { orderId: ID.open, inspectionId: i.id, text: "battery's good" });
    assert.deepEqual(r.body.results.map((x: Row) => x.name), ['Battery']); assert.equal(f.writes().length, before);
  });
  it('stores photos once, only real JPEGs, only for signed-in people', async () => {
    const i = await start(), id = randomUUID(), data = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(400)]).toString('base64'), b = { id, orderId: ID.open, itemId: i.items[0].id, data };
    assert.equal((await send('/tech/api/photo', b)).status, 200); assert.equal((await send('/tech/api/photo', b)).status, 200); assert.equal(Object.keys((await load()).photos).length, 1);
    assert.equal((await send('/tech/api/photo', { ...b, id: randomUUID(), data: Buffer.alloc(400).toString('base64') })).status, 400);
    assert.equal((await send('/tech/api/photo', { ...b, id: '../../x' })).status, 400);
    const get = (cookie: string) => f.real(`${base}/tech/api/photo/${id}`, { headers: { cookie } }); assert.equal((await get('')).status, 401); assert.equal((await get(kamal)).headers.get('content-type'), 'image/jpeg');
    const mike = await join(ID.mike);
    assert.equal((await send('/tech/api/photo/delete', { id }, mike)).status, 403); assert.equal((await send('/tech/api/photo/delete', { id })).status, 200);
  });
  it('serves the pages with security headers', async () => {
    const cwd = process.cwd(), d = mkdtempSync(path.join(tmpdir(), 'techp-')); mkdirSync(path.join(d, 'public')); writeFileSync(path.join(d, 'public', 'tech.html'), '<!DOCTYPE html>'); process.chdir(d);
    try { const r = await f.real(base + '/tech'); assert.equal(r.status, 200); assert.match(r.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/); } finally { process.chdir(cwd); }
  });
});
