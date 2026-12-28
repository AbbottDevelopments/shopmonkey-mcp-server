// A private door for Jarvis, the owner's assistant. It needs JARVIS_KEY and offers only what is listed here:
// looking things up, and handing requests to the estimator, whose own approvals still go back to the owner.
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { newConversation, runTurn, type Conversation } from './web/agent.js';
import { ipOf, lockedOut } from './web/auth.js';
import { handlers as reports } from './tools/reports.js';
import { runTool } from './registry.js';
import * as goal from './tech/goal.js';
import { job, today } from './tech/shop.js';
import { searchJobs } from './tech/recent.js';
import { load } from './tech/store.js';

type Row = Record<string, unknown>;
interface Ask { id: string; status: 'working' | 'asking' | 'done' | 'failed'; text: string; at: number; approval?: { id: string; title: string; summary: string; resolve: (ok: boolean) => void }; stop: AbortController }

const asks = new Map<string, Ask>();
const chats = new Map<string, Conversation>();
let running = 0;
/** Estimates Jarvis has running, so an update waits for them too. */
export const jarvisRunning = (): number => running;

const fail = (status: number, message: string): Error => Object.assign(new Error(message), { status });
function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
let wrong: number[] = [];
function allowed(req: IncomingMessage): boolean {
  const key = Buffer.from(process.env.JARVIS_KEY ?? ''), given = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
  wrong = wrong.filter((t) => t > Date.now() - 600_000);
  if (lockedOut(ipOf(req)) || wrong.length >= 30) return false;
  if (key.length >= 24 && key.length === given.length && timingSafeEqual(key, given)) return true;
  wrong.push(Date.now());
  return false;
}
async function body(req: IncomingMessage): Promise<Row> {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 30_000) throw fail(413, 'Too long'); }
  try { return JSON.parse(s || '{}') as Row; } catch { throw fail(400, 'Bad JSON'); }
}

// Shopmonkey is asked gently: the same question within a few minutes gets the same answer.
const kept = new Map<string, { at: number; value: Promise<unknown> }>();
function keep<T>(key: string, minutes: number, get: () => Promise<T>): Promise<T> {
  const k = kept.get(key);
  if (k && Date.now() - k.at < minutes * 60_000) return k.value as Promise<T>;
  const value = get();
  kept.set(key, { at: Date.now(), value });
  value.catch(() => kept.delete(key));
  if (kept.size > 100) kept.delete(kept.keys().next().value!);
  return value;
}
export const SOON = { ms: 20_000 };
const DAY = /^\d{4}-\d\d-\d\d$/, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
async function report(name: string, args: Row): Promise<Row> {
  const r = (await reports[name](args)) as { content: Array<{ text?: string }>; isError?: boolean };
  if (r.isError) throw new Error(r.content[0]?.text ?? 'That report failed');
  return JSON.parse(r.content[0]?.text ?? '{}') as Row;
}
/** Midnight to midnight in the shop's own time, whatever the clocks are doing that day. */
function dayRange(day: string): [string, string] {
  const at = (d: string): Date => {
    const guess = new Date(`${d}T08:00:00Z`), hour = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', hour: '2-digit', hourCycle: 'h23' }).format(guess));
    return new Date(guess.getTime() - (hour > 12 ? hour - 24 : hour) * 3600_000);
  };
  const next = new Date(`${day}T12:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
  return [at(day).toISOString(), at(next.toISOString().slice(0, 10)).toISOString()];
}

function ask(message: string, chat: string): Ask {
  if (running >= 2) throw fail(409, 'The estimator is already busy with two requests');
  const a: Ask = { id: randomUUID(), status: 'working', text: '', at: Date.now(), stop: new AbortController() };
  for (const [k, x] of asks) if (Date.now() - x.at > 24 * 3600_000) asks.delete(k);
  for (const [k, c] of chats) if (Date.now() - c.updated > 8 * 3600_000) chats.delete(k);
  asks.set(a.id, a);
  const conv = chats.get(chat) ?? newConversation();
  chats.set(chat, conv);
  const approve = (title: string, summary: string): Promise<boolean> => new Promise((done) => {
    const timer = setTimeout(() => a.approval?.resolve(false), 30 * 60_000);
    a.approval = { id: randomUUID(), title, summary, resolve: (ok) => { clearTimeout(timer); a.approval = undefined; a.status = 'working'; done(ok); } };
    a.status = 'asking';
  });
  const timer = setTimeout(() => a.stop.abort(), 60 * 60_000);
  running++;
  runTurn(conv, message, () => {}, approve, a.stop.signal)
    .then((text) => { a.text = text; a.status = 'done'; })
    .catch((e: Error) => { a.text = e.message; a.status = 'failed'; })
    .finally(() => { running--; clearTimeout(timer); });
  return a;
}
const view = (a: Ask): Row => ({ id: a.id, status: a.status, text: a.text, approval: a.approval && { id: a.approval.id, title: a.approval.title, summary: a.approval.summary } });

export async function handleJarvis(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (!allowed(req)) throw fail(401, 'No');
    const url = new URL(req.url ?? '/', 'http://x'), p = url.pathname.replace('/jarvis/', ''), q = url.searchParams, get = req.method === 'GET', post = req.method === 'POST';
    if (get && p === 'day') {
      const day = q.get('date') ?? '';
      if (!DAY.test(day)) throw fail(400, 'Bad day');
      const [from, to] = dayRange(day);
      // Whatever isn't ready soon is left out this time; it carries on being worked out, so asking again is quick.
      const part = async (f: () => Promise<unknown>): Promise<unknown> => {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise((r) => { timer = setTimeout(() => r({ notReady: 'Still being counted. Ask again in a minute' }), SOON.ms); });
        try { return await Promise.race([f(), late]); } catch (e) { return { error: (e as Error).message }; } finally { clearTimeout(timer); }
      };
      const isToday = day === new Date().toLocaleDateString('en-CA', { timeZone: 'America/Vancouver' });
      const [jobs, board, bay] = await Promise.all([
        part(() => keep(`day|${day}`, 3, () => today({ name: 'Jarvis', role: 'advisor' }, from, to))),
        isToday ? part(() => keep('goal', 3, () => goal.board())) : null,
        part(async () => { const all = Object.values((await load()).findings).filter((f) => !f.done && !['waiting', 'pricing', 'already'].includes(f.state)); return { jobsWithNewFindings: new Set(all.map((f) => f.orderId)).size }; }),
      ]);
      return send(res, 200, { day, appointments: jobs, goal: board, fromTheBay: bay });
    }
    if (get && p === 'find') return send(res, 200, await searchJobs(String(q.get('q') ?? '').slice(0, 80)));
    if (get && p === 'job') {
      const id = q.get('id') ?? '';
      if (!UUID.test(id)) throw fail(400, 'Bad id');
      return send(res, 200, await job(id, { name: 'Jarvis', role: 'advisor' }));
    }
    if (get && p === 'open-estimates') return send(res, 200, await keep('open', 15, () => report('report_open_estimates', {})));
    if (get && p === 'revenue') {
      const from = q.get('from') ?? '', to = q.get('to') ?? '';
      if (!DAY.test(from) || !DAY.test(to) || from > to) throw fail(400, 'Bad dates');
      return send(res, 200, await keep(`rev|${from}|${to}`, 15, () => report('report_revenue_summary', { startDate: from, endDate: to })));
    }
    if (get && p === 'books') return send(res, 200, await goal.books());
    if (get && p === 'past-jobs') return send(res, 200, await runTool('find_past_jobs', { query: String(q.get('q') ?? '').slice(0, 200), limit: 8 }));
    if (post && p === 'ask') {
      const b = await body(req), message = String(b.message ?? '').trim();
      if (!message) throw fail(400, 'Empty message');
      return send(res, 200, view(ask(message, String(b.chat ?? 'main').slice(0, 60))));
    }
    const m = /^ask\/([0-9a-f-]{36})(\/answer)?$/.exec(p), a = m && asks.get(m[1]);
    if (m && !a) throw fail(404, 'That request is gone. The site may have restarted');
    if (a && get && !m![2]) return send(res, 200, view(a));
    if (a && post && m![2]) {
      const b = await body(req);
      if (!a.approval || a.approval.id !== b.approval) throw fail(409, 'That question has passed');
      a.approval.resolve(b.ok === true);
      return send(res, 200, { ok: true });
    }
    throw fail(404, 'Not found');
  } catch (e) {
    const status = (e as { status?: number }).status ?? 500;
    if (status === 500) process.stderr.write(`Jarvis door: ${(e as Error).message}\n`);
    if (!res.headersSent) send(res, status, { error: (e as Error).message });
  }
}
