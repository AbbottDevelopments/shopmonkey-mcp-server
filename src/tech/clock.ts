// Clocking on and off repairs, using Shopmonkey's own time clock, and assigning the technician.
import { shopmonkeyRequest, sanitizePathParam as sp } from '../client.js';
import { knownTeam, type TechUser } from './auth.js';
import { changed, editable, fail, getOrder, inOrder, type Row } from './shop.js';

const rows = (x: unknown): Row[] => (Array.isArray(x) ? (x as Row[]) : []);
const ask = (code: string, message: string): Error => Object.assign(fail(409, message), { code });
const me = (u: TechUser): string => { if (!u.shopId) throw fail(403, 'Sign in as a technician to clock on.'); return u.shopId; };

async function active(shopId: string): Promise<Row | undefined> {
  const r = await shopmonkeyRequest<Row[]>('POST', '/timesheet/search', { where: { technicianId: { in: [shopId] }, inProgress: { equals: true } }, limit: 10 });
  return rows(r).filter((t) => t.technicianId === shopId && !t.clockOut && t.inProgress !== false).sort((a, b) => String(b.clockIn).localeCompare(String(a.clockIn)))[0];
}
async function describe(t: Row | undefined): Promise<Row | null> {
  if (!t) return null;
  const o = t.orderId ? await getOrder(String(t.orderId)).catch(() => undefined) : undefined;
  return { since: t.clockIn, orderId: t.orderId ?? null, serviceId: t.serviceId ?? null, laborId: t.laborId ?? null, number: o ? String(o.number) : '', vehicle: o ? String(o.generatedVehicleName ?? '') : '' };
}
export const status = async (u: TechUser): Promise<Row | null> => (u.shopId ? describe(await active(u.shopId)) : null);

const stop = (t: Row): Promise<unknown> => shopmonkeyRequest('PUT', `/timesheet/${sp(String(t.id))}/clock_out`, { clockOutPlatform: 'Web' });
export const off = (u: TechUser): Promise<null> => inOrder(`clock:${me(u)}`, async () => { const t = await active(me(u)); if (t) { await stop(t); changed(String(t.orderId ?? '')); } return null; });

const serviceOf = async (orderId: string, serviceId: string): Promise<Row> => {
  const s = rows(await shopmonkeyRequest<Row[]>('GET', `/order/${sp(orderId)}/service`)).find((x) => x.id === serviceId);
  if (!s) throw fail(404, 'That repair is gone from this job.');
  return s;
};
async function setTech(orderId: string, s: Row, shopId: string, take: boolean): Promise<number> {
  const lines = rows(s.labors).filter((l) => (take ? l.technicianId !== shopId : !l.technicianId));
  for (const l of lines) await shopmonkeyRequest('PUT', `/order/${sp(orderId)}/service/${sp(String(s.id))}/labor/${sp(String(l.id))}`, { technicianId: shopId });
  return lines.length;
}

/**
 * Clock on to one repair and put it under this technician's name.
 * mode "take" moves it from another technician, "help" leaves the assignment alone.
 */
export const on = (u: TechUser, orderId: string, serviceId: string, opt: { mode?: string; swap?: boolean }): Promise<Row> => inOrder(`clock:${me(u)}`, async () => {
  const shopId = me(u);
  await editable(orderId, true);
  const s = await serviceOf(orderId, serviceId), labors = rows(s.labors);
  const other = labors.map((l) => l.technicianId).find((t) => t && t !== shopId);
  if (other && opt.mode !== 'take' && opt.mode !== 'help') throw ask('assigned', `This is assigned to ${knownTeam()?.find((m) => m.id === other)?.name ?? 'another tech'}.`);
  const t = await active(shopId);
  const here = t && t.orderId === orderId && (t.serviceId === serviceId || labors.some((l) => l.id === t.laborId));
  if (t && !here) {
    if (!opt.swap) { const d = await describe(t); throw ask('active', d?.number ? `You're clocked on to RO ${String(d.number)}, ${String(d.vehicle)}.` : "You're already clocked in."); }
    await stop(t);
  }
  let clock = t;
  if (!here) {
    const base = { technicianId: shopId, orderId, clockInPlatform: 'Web' };
    const send = async (body: Row): Promise<Row> => { const r = await shopmonkeyRequest<Row>('POST', '/timesheet/clock_in', body); return (r.current ?? r) as Row; };
    try {
      clock = await send(labors.length === 1 ? { ...base, activity: 'Labor', serviceId, laborId: labors[0].id } : { ...base, activity: 'Service', serviceId });
    } catch (e) {
      // Only when Shopmonkey clearly said no to the detailed entry: record it against the whole job instead.
      if (!/Shopmonkey API error/.test((e as Error).message) || (await active(shopId))) throw t ? fail(502, `You were clocked off the last job, but clocking on failed: ${(e as Error).message}`) : e;
      process.stdout.write(`tech-clock fallback ${JSON.stringify({ reason: (e as Error).message.slice(0, 200) })}\n`);
      clock = await send({ ...base, activity: 'Order', note: String(s.name ?? '').slice(0, 200) });
    }
  }
  let warning: string | undefined;
  if (opt.mode !== 'help') try { await setTech(orderId, s, shopId, opt.mode === 'take'); } catch { warning = "You're clocked on, but Shopmonkey didn't save the assignment."; }
  changed(orderId);
  return { clock: await describe({ ...clock, orderId, serviceId }), warning };
});

/** Put every unassigned repair on a job under this technician's name. */
export const assign = (u: TechUser, orderId: string): Promise<Row> => inOrder(orderId, async () => {
  const shopId = me(u); await editable(orderId, true);
  let n = 0;
  for (const s of rows(await shopmonkeyRequest<Row[]>('GET', `/order/${sp(orderId)}/service`))) if (s.recommended !== true) n += await setTech(orderId, s, shopId, false);
  if (!n) throw fail(409, 'Nothing here is waiting for a tech.');
  changed(orderId); return { assigned: n };
});
