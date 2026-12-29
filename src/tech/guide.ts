// Interactive repair guides for the tech tool. Written by Claude for the exact vehicle and job, using the
// shop's own data (VIN decode, Open Labor Project times and fluid specs, the shop's past invoices) for the
// facts it has. It is NOT the factory procedure. Shop rule: never guess a spec. Every torque value, angle,
// sequence, capacity, fluid type and routing must be confirmed by at least TWO independent sources (web pages the
// search actually returned, or the shop's own data). checkSpecs() enforces that on the server: anything with fewer
// is shown as "not confirmed — check OEM" with no number, and numbers are scrubbed from step text.
// Guides are kept on the volume, so the second tech to open the same job on the same vehicle gets it instantly.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { runTool } from '../registry.js';
import { decodeVin } from '../tools/vin.js';
import { fail, type Row } from './shop.js';
import { BG_HOST, BG_INDEX, BG_SOURCE, bgBrief, bgProcedure, isBgFuelJob } from './bg.js';

const file = () => path.join(process.env.DATA_DIR || './data', 'guides.json');
let cache: Record<string, Row> | undefined;
const pending = new Map<string, Promise<Row>>();
async function load(): Promise<Record<string, Row>> {
  if (cache) return cache;
  try { cache = JSON.parse(await fs.readFile(file(), 'utf8')) as Record<string, Row>; } catch { cache = {}; }
  return cache;
}
async function store(): Promise<void> {
  const f = file();
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(`${f}.tmp`, JSON.stringify(cache ?? {}));
  await fs.rename(`${f}.tmp`, f);
}
export function _resetGuides(): void { cache = {}; pending.clear(); }

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const GUIDE_VERSION = 'v5'; // bump when the guide style changes, so saved guides are rewritten
// Same job, different wording ("Replace front brake pads & rotors" / "Front pads and rotors - replace") -> one key,
// so the guide (and its 3D walkthrough) is shared instead of written again.
const FILLER = new Set(['replace', 'replacement', 'r', 'rr', 'and', 'the', 'a', 'an', 'of', 'w', 'with', 'service', 'job', 'labor', 'labour', 'install', 'new', 'both', 'set', 'qty', 'perform']);
export function jobKey(job: string): string {
  return [...new Set(norm(job.replace(/r\s*&\s*r|r\/r/gi, ' ')).split(' ').filter((w) => w && !FILLER.has(w)).map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)))].sort().join(' ') || norm(job);
}
export function guideKey(vehicle: string, engine: string, job: string): string { return [GUIDE_VERSION, norm(vehicle), norm(engine), jobKey(job)].join('|'); }

/* ---- spec bank: specs confirmed once for a vehicle are reused by every other job on it ---- */
const bankFile = () => path.join(process.env.DATA_DIR || './data', 'spec-bank.json');
let bank: Record<string, Row[]> | undefined;
async function loadBank(): Promise<Record<string, Row[]>> {
  if (bank) return bank;
  try { bank = JSON.parse(await fs.readFile(bankFile(), 'utf8')) as Record<string, Row[]>; } catch { bank = {}; }
  return bank;
}
async function storeBank(): Promise<void> {
  const f = bankFile(); await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(`${f}.tmp`, JSON.stringify(bank ?? {})); await fs.rename(`${f}.tmp`, f);
}
export function _resetBank(): void { bank = {}; }
const vehKey = (vehicle: string, engine: string) => [norm(vehicle), norm(engine)].join('|');
/** Confirmed specs already on file for this vehicle. */
export async function bankedSpecs(vehicle: string, engine: string): Promise<Row[]> { return (await loadBank())[vehKey(vehicle, engine)] ?? []; }
/** Add newly confirmed specs to the vehicle's bank (one per item; a newer confirmation replaces an older one). */
async function addToBank(vehicle: string, engine: string, specs: Row[]): Promise<void> {
  const b = await loadBank(), k = vehKey(vehicle, engine), list = b[k] ?? [];
  let changed = false;
  for (const x of specs.filter((y) => y.confirmed)) {
    const item = norm(x.item), at = list.findIndex((y) => norm(y.item) === item), row = { item: x.item, kind: x.kind, value: x.value, sources: x.sources, confirmedAt: new Date().toISOString() };
    if (at >= 0) list[at] = row; else list.push(row);
    changed = true;
  }
  if (changed) { b[k] = list.slice(-200); await storeBank(); }
}

export function parseGuide(text: string): Row {
  let g: Row;
  try { g = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Row; } catch { throw fail(502, 'The guide came back unreadable. Try again.'); }
  const list = (x: unknown, n: number) => (Array.isArray(x) ? x : []).map((v) => (typeof v === 'string' ? v.trim() : v)).filter(Boolean).slice(0, n);
  const sections = (Array.isArray(g.sections) ? (g.sections as Row[]) : []).slice(0, 12).map((s) => ({
    title: String(s.title ?? '').slice(0, 120),
    steps: (Array.isArray(s.steps) ? (s.steps as Row[]) : []).slice(0, 30).map((st) => ({
      text: String(typeof st === 'string' ? st : st.text ?? '').slice(0, 600),
      caution: typeof st === 'object' && st.caution ? String(st.caution).slice(0, 300) : undefined,
      tip: typeof st === 'object' && st.tip ? String(st.tip).slice(0, 300) : undefined,
      spec: typeof st === 'object' && st.spec ? String(st.spec).slice(0, 40) : undefined,
    })).filter((st) => st.text),
  })).filter((s) => s.steps.length);
  if (!sections.length) throw fail(502, 'The guide came back empty. Try again.');
  return {
    title: String(g.title ?? '').slice(0, 160), summary: String(g.summary ?? '').slice(0, 500),
    confirmFirst: list(g.confirmFirst, 8), tools: list(g.tools, 20), parts: list(g.parts, 20), safety: list(g.safety, 8),
    sections, specs: (Array.isArray(g.specs) ? (g.specs as Row[]) : []).slice(0, 30).map((x, i) => ({
      id: String(x.id ?? `s${i + 1}`).slice(0, 40), kind: String(x.kind ?? 'other').slice(0, 20), item: String(x.item ?? '').slice(0, 120), value: String(x.value ?? '').slice(0, 300),
      conflict: x.conflict ? String(x.conflict).slice(0, 300) : undefined,
      sources: (Array.isArray(x.sources) ? (x.sources as Row[]) : []).slice(0, 6).map((q) => ({ title: String(q.title ?? '').slice(0, 120), url: String(q.url ?? '').slice(0, 500) })).filter((q) => q.url),
    })).filter((x) => x.item),
    finalChecks: list(g.finalChecks, 12),
    shortcuts: (Array.isArray(g.shortcuts) ? (g.shortcuts as Row[]) : []).slice(0, 8).map((x) => ({
      tip: String(x.tip ?? '').slice(0, 300), saves: x.saves ? String(x.saves).slice(0, 60) : undefined, step: x.step ? String(x.step).slice(0, 120) : undefined,
      sources: (Array.isArray(x.sources) ? (x.sources as Row[]) : []).slice(0, 6).map((q) => ({ title: String(q.title ?? '').slice(0, 120), url: String(q.url ?? '').slice(0, 500) })).filter((q) => q.url),
    })).filter((x) => x.tip),
  };
}

/* ---- the two-source rule ---- */
// Numbers that are specs: torque, angle, capacity, pressure, viscosity. Socket sizes (mm) are left alone.
const SPEC_NUM = /\b\d+(?:[.,]\d+)?(?:\s*(?:-|–|to)\s*\d+(?:[.,]\d+)?)?\s*(?:N[·.\s-]?m\b|Nm\b|kgf[·.\s-]?m|ft[\s.·-]*lbs?\b|lbs?[\s.·-]*ft\b|in[\s.·-]*lbs?\b|lbs?[\s.·-]*in\b|qts?\b|quarts?\b|litres?\b|liters?\b|L\b|ml\b|oz\b|psi\b|kPa\b|bar\b|°|degrees?\b)|\b[05]?\d{1,2}W-?\d{2}\b/gi;
export const scrubSpecs = (t: string): string => t.replace(SPEC_NUM, '(see spec)').replace(/(\(see spec\)[\s,+]*)+/g, '(see spec) ');
const SHOP_SOURCES: Record<string, string> = { [BG_SOURCE]: 'BG Products: official Platinum fuel service instructions', 'shop:fluids': 'Shop data: fluid specs (Open Labor Project)', 'shop:labor': 'Shop data: Open Labor Project', 'shop:invoices': "Shop data: this shop's past invoices" };
const normUrl = (u: string) => u.trim().replace(/^(https?:\/\/)www\./i, '$1').replace(/#.*$/, '').replace(/[?&](utm_[^=]+|fbclid)=[^&]*/g, '').replace(/\/+$/, '').toLowerCase();
const hostOf = (u: string) => { if (u.startsWith('shop:')) return 'shop'; try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
/**
 * Keep only sources that really exist (URLs the web search returned, or shop data we actually had), then confirm a
 * spec only with 2+ different sites agreeing and no conflict. Unconfirmed specs lose their value; steps and lists
 * lose any spec-looking numbers, so nothing guessed reaches the tech.
 */
export function checkSpecs(g: Row, seen: Set<string>, shopKeys: Set<string>): Row {
  const realSources = (list: unknown) => ((list ?? []) as Row[]).filter((q) => (String(q.url).startsWith('shop:') ? shopKeys.has(String(q.url)) : seen.has(normUrl(String(q.url)))))
    .map((q) => ({ title: String(q.url).startsWith('shop:') ? SHOP_SOURCES[String(q.url)] ?? 'Shop data' : String(q.title || hostOf(String(q.url))), url: String(q.url) }));
  // Time savers follow the same rule: only shown when two different sites describe the same shortcut.
  const shortcuts = ((g.shortcuts ?? []) as Row[]).map((x) => { const real = realSources(x.sources); return { ...x, tip: scrubSpecs(String(x.tip)), sources: real, sites: new Set(real.map((q) => hostOf(q.url)).filter(Boolean)).size }; })
    .filter((x) => x.sites >= 2).map(({ sites: _s, ...x }) => x);
  const specs = ((g.specs ?? []) as Row[]).map((x) => {
    const real = realSources(x.sources);
    const sites = new Set(real.map((q) => hostOf(q.url)).filter(Boolean));
    // BG's own instructions are the authority for BG's own service (run times, RPM, adaptors).
    const confirmed = (sites.size >= 2 || real.some((q) => q.url === BG_SOURCE || hostOf(q.url) === BG_HOST)) && !x.conflict && Boolean(String(x.value).trim());
    return { ...x, sources: real, siteCount: sites.size, confirmed, value: confirmed ? x.value : "" } as Row;
  });
  const byId = new Map(specs.map((x) => [String(x.id), x]));
  const sections = ((g.sections ?? []) as Row[]).map((sec) => ({ ...sec, steps: ((sec.steps ?? []) as Row[]).map((st) => {
    const ref = st.spec ? byId.get(String(st.spec)) : undefined;
    return { ...st, text: scrubSpecs(String(st.text)), caution: st.caution ? scrubSpecs(String(st.caution)) : undefined, tip: st.tip ? scrubSpecs(String(st.tip)) : undefined,
      spec: ref ? { item: ref.item, value: ref.value, confirmed: ref.confirmed } : undefined };
  }) }));
  const clean = (k: string) => ((g[k] ?? []) as unknown[]).map((v) => scrubSpecs(String(v)));
  return { ...g, sections, specs, shortcuts, parts: clean('parts'), confirmFirst: clean('confirmFirst'), finalChecks: clean('finalChecks'), safety: clean('safety'), summary: scrubSpecs(String(g.summary ?? '')),
    confirmedCount: specs.filter((x) => x.confirmed).length, specCount: specs.length };
}

async function facts(vehicle: string, vin: string, job: string): Promise<Row> {
  const out: Row = {};
  let year: number | undefined, make: string | undefined, model: string | undefined, engine: string | undefined;
  if (vin) {
    try { const d = await decodeVin(vin); if (d.valid) { out.vinDecode = d; year = d.year as number; make = d.make as string; model = d.model as string; engine = d.engine as string; } } catch { /* ok */ }
  }
  if (!year) { const m = /^(\d{4})\s+(\S+)\s+(\S+)/.exec(vehicle); if (m) { year = Number(m[1]); make = m[2]; model = m[3]; } }
  if (year && make && model) {
    const veh = { year, make, model, engine, vin: vin || undefined };
    const safe = async (p: Promise<unknown>) => { try { return await Promise.race([p, new Promise((r) => setTimeout(() => r(undefined), 12_000))]); } catch { return undefined; } };
    const [labor, fluids, past] = await Promise.all([
      safe(runTool('lookup_labor_times', { ...veh, job })),
      /oil|fluid|coolant|flush|trans|diff|brake|power steering|atf|filter|pan|pump|radiator|hose|axle|seal|caliper|line|cooler|gasket/i.test(job) ? safe(runTool('lookup_fluid_specs', veh)) : undefined,
      safe(runTool('find_past_jobs', { query: job, year, make, model, limit: 2 })),
    ]);
    out.laborGuide = labor; out.fluidSpecs = fluids; out.pastJobs = past;
  }
  return out;
}

const PROMPT = `You write repair guides for professional technicians at an independent shop in BC, Canada. They are experienced: keep it short.
Write the guide for EXACTLY this vehicle and job, using the shop data given and web research.

SHOP RULE - NEVER GUESS A SPEC. Every torque value, torque angle, tightening sequence, one-time-use/torque-to-yield bolt, fluid type,
fluid capacity, pressure, belt/hose/wire routing and adjustment value must be confirmed by AT LEAST TWO independent sources:
- Search the web for each one (prefer OEM/owner's manual, factory service info excerpts, TSBs, parts makers' install instructions,
  established repair databases; forums only to corroborate). Two pages on the same website count as ONE source.
- Shop data counts as one source: cite it as url "shop:fluids" (fluidSpecs), "shop:labor" (laborGuide) or "shop:invoices" (pastJobs).
- Cite the exact URLs the search returned. Never invent a URL. If you can't find two that agree, still list the spec with the
  sources you found and set "conflict" (if they disagree) - the shop will look it up in OEM info. Do not fill in a value from memory.
- Specs go ONLY in "specs". In steps, refer to one with "spec":"<id>" and write "Torque to spec" style text - no numbers with units
  in step text, parts, cautions or tips (socket/bolt sizes in mm are fine). Fluid types/viscosities also only in specs.
- "Already confirmed for this vehicle" specs in the request were checked on an earlier job: reuse them as they are (same value and
  source URLs) instead of searching again, and only research the specs that aren't on that list.
- PART LAYOUT: add specs with "kind":"layout" describing how THIS car's parts in the job are physically built, so the 3D drawing
  matches the car: suspension type and the number/type of arms or links (e.g. "Front lower: two separate links per side (front + rear),
  aluminum", "One-piece L-shaped lower arm with vertical rear bushing", "5-link rear"), strut vs separate shock and spring, floating vs
  fixed caliper and piston count, disc vs drum, lug nuts vs lug bolts, spin-on vs cartridge oil filter, belt/hose routing. Same
  two-source rule, cited the same way.
- TIME SAVERS ("shortcuts"): look for real, proven ways techs do this job faster on THIS car (e.g. a bolt reachable from the wheel
  well with a swivel instead of removing a part, a part that comes out without pulling the subframe, a known trick for a seized bolt,
  doing an overlapping job at the same time). Each needs 2+ sources from different sites (technician forums and video write-ups are fine
  here), cited like specs. NEVER a shortcut that skips a torque spec, a safety step, a one-time-use part or a required procedure (e.g.
  bleeding, relearn, alignment). Say which step it applies to and roughly what it saves. Leave the list empty if you find none.
- Routing and sequences: describe them in the spec value (e.g. "Crisscross from centre out, 2 passes") with their sources.
Style:
- Point form only. Each step is ONE short line (max ~12 words), starting with a verb: "Remove 4 x 12 mm pan bolts". No explanations, no filler.
- Put fastener sizes in the step where they're used.
- caution/tip only when it really matters, max ~10 words.
- summary: one short line.
Tools: ONLY special tools and the socket/wrench/bit sizes needed (e.g. "10, 12, 14 mm sockets", "T45 Torx", "seal cutter", "spring compressor"). Never list obvious things (hoist, jack, stands, drain pan, ratchet, gloves, rags, scraper).
Parts: parts and fluids needed (fluid type and capacity go in specs, not here).
Safety: only real job-specific hazards (high voltage, airbag, spring tension, hot exhaust). Usually none.
If the variant matters (engine, 2WD/4WD, upper vs lower pan), say which you assumed in confirmFirst (short).
No part numbers unless they are in the shop data.
Reply with JSON only:
{"title":"...","summary":"one line","confirmFirst":["..."],"tools":["..."],"parts":["..."],"safety":[],
 "sections":[{"title":"Install","steps":[{"text":"Torque pan bolts to spec","spec":"s1"}]}],
 "specs":[{"id":"s1","kind":"torque","item":"Oil pan bolts","value":"10 N·m (89 in·lb), centre out","sources":[{"title":"...","url":"https://..."},{"title":"...","url":"https://..."}]}],
 "shortcuts":[{"tip":"...","step":"Remove the lower arm","saves":"~30 min","sources":[{"title":"...","url":"https://..."},{"title":"...","url":"https://..."}]}],
 "finalChecks":["..."]}`;

/** The guide for this vehicle and job: from the cache, or written now. */
export async function guideFor(input: { vehicle: string; vin: string; job: string; note?: string; fresh?: boolean }): Promise<Row> {
  if (!process.env.ANTHROPIC_API_KEY) throw fail(503, 'Guides are not set up yet (ANTHROPIC_API_KEY on Railway).');
  const job = input.job.trim().slice(0, 200);
  if (!job) throw fail(400, 'Which job?');
  const all = await load();
  let engine = '';
  if (input.vin) { try { const d = await decodeVin(input.vin); if (d.valid) engine = String(d.engine ?? ''); } catch { /* ok */ } }
  const bg = isBgFuelJob(job);
  const key = guideKey(input.vehicle, engine, job) + (bg ? '|bg2' : '');
  if (!input.fresh && all[key]) return { ...all[key], key, cached: true };
  const running = pending.get(key);
  if (running) return running;
  const p = (async () => {
    const base = await facts(input.vehicle, input.vin, job);
    const shopKeys = new Set<string>([base.fluidSpecs ? 'shop:fluids' : '', base.laborGuide ? 'shop:labor' : '', base.pastJobs ? 'shop:invoices' : ''].filter(Boolean));
    const messages: Row[] = [{ role: 'user', content: `Vehicle: ${input.vehicle}${engine ? ` (${engine})` : ''}${input.vin ? `, VIN ${input.vin}` : ''}\nJob: ${job}${input.note ? `\nAdvisor's note on the job: ${input.note.slice(0, 500)}` : ''}\n\nShop data (JSON):\n${JSON.stringify(base).slice(0, 12_000)}` }];
    let bgFetch = false, bgPage = '';
    if (bg) {
      const r = await bgProcedure(input.vehicle, engine);
      (messages[0] as Row).content += bgBrief(r);
      if (r.found) { shopKeys.add(BG_SOURCE); bgPage = r.found.url; }
      bgFetch = Boolean(r.blocked);
    }
    const banked = await bankedSpecs(input.vehicle, engine);
    const seen = new Set<string>(banked.flatMap((x) => ((x.sources ?? []) as Row[]).map((q) => normUrl(String(q.url)))));
    if (banked.length) (messages[0] as Row).content += `\n\nAlready confirmed for this vehicle (JSON):\n${JSON.stringify(banked.map((x) => ({ item: x.item, kind: x.kind, value: x.value, sources: x.sources }))).slice(0, 8000)}`;
    let text = '', cutOff = false;
    for (let round = 0; round < 7; round++) {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': String(process.env.ANTHROPIC_API_KEY), 'anthropic-version': '2023-06-01', ...(bgFetch ? { 'anthropic-beta': 'web-fetch-2025-09-10' } : {}) },
        body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6', max_tokens: 32000, system: PROMPT, messages,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: Number(process.env.GUIDE_SEARCHES || 12) },
            // BG jobs: Anthropic opens BG's instruction pages (BG's site refuses our server), and only BG's site.
            ...(bgFetch ? [{ type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 4, allowed_domains: [BG_HOST] }] : [])] }),
      });
      const data = (await res.json().catch(() => ({}))) as Row;
      if (!res.ok) throw fail(res.status === 429 || res.status === 529 ? 503 : 502, res.status === 429 || res.status === 529 ? 'Claude is busy. Try again in a minute.' : `Guide failed: ${String(((data.error ?? {}) as Row).message ?? res.status)}`);
      const blocks = (data.content ?? []) as Row[];
      for (const b of blocks) {
        if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content as Row[]) if (r.url) seen.add(normUrl(String(r.url)));
        if (b.type === 'web_fetch_tool_result') { const c = (b.content ?? {}) as Row; if (c.type === 'web_fetch_result' && c.url) seen.add(normUrl(String(c.url))); }
        if (b.type === 'text') { text += String(b.text); for (const c of (b.citations ?? []) as Row[]) if (c.url) seen.add(normUrl(String(c.url))); }
      }
      process.stdout.write(`guide ${JSON.stringify({ round, stop: data.stop_reason, urls: seen.size, chars: text.length, ...(bgFetch ? { bg: [...seen].filter((u) => u.includes(BG_HOST)) } : {}) })}\n`);
      if (data.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: blocks }); continue; }
      // Cut off mid-reply (a big job with many specs): keep the research and ask once for the whole JSON again, tighter.
      if (data.stop_reason === 'max_tokens' && !cutOff) {
        cutOff = true; text = '';
        messages.push({ role: 'assistant', content: blocks }, { role: 'user', content: 'Your reply was cut off. Do not search again. Reply with the complete guide JSON only, compact: short step text, at most 3 sources per spec, no prose.' });
        continue;
      }
      break;
    }
    const g = checkSpecs(parseGuide(text), seen, shopKeys);
    const lg = base.laborGuide as Row | undefined;
    const t = Array.isArray(lg?.laborTimes) ? ((lg!.laborTimes as Row[])[0]) : undefined;
    await addToBank(input.vehicle, engine, (g.specs ?? []) as Row[]);
    // BG jobs: the techs get a button to BG's own page for the engine (or BG's list when none was found).
    const bgLink = bg ? (bgPage || [...seen].find((u) => u.includes(`${BG_HOST}/reference/`) && !u.includes('/platref')) || BG_INDEX) : undefined;
    const out = { ...g, ...(bgLink ? { bgLink: bgLink.startsWith('http') ? bgLink.replace(/^https?:\/\/(www\.)?/, 'https://www.') : bgLink } : {}), key, jobKey: jobKey(job), reusedSpecs: banked.length, vehicle: input.vehicle, engine: engine || undefined, job, bookHours: t?.hours, madeAt: new Date().toISOString() };
    all[key] = out;
    await store();
    return out;
  })();
  pending.set(key, p);
  try { return await p; } finally { pending.delete(key); }
}

/* ---- Quick specs: oil, transmission fluid and wheel torque for the vehicle ----
   Same research and two-source rule as the guides (cached per vehicle and engine), reference values only. */
export const QUICK_JOB = 'Quick reference specs';
const QUICK_NOTE = 'Reference card only, no repair procedure needed (one short section is fine). Find, with sources: engine oil viscosity and spec (e.g. API/ILSAC/OEM approval), engine oil capacity with filter, transmission fluid type (the exact OEM fluid name/spec), transmission fluid capacity (drain and refill, and total/dry if listed), and wheel lug nut torque. Give each as its own spec.';
const QUICK_KINDS: [string, string, (s: string, kind: string) => boolean][] = [
  ['oilType', 'Engine oil type', (s, k) => /\boil\b/.test(s) && !/trans|gear|diff|power steering|brake/.test(s) && k !== 'capacity' && !/capacit|quantit|fill|litre|liter|quart/.test(s)],
  ['oilCap', 'Engine oil capacity', (s, k) => /\boil\b/.test(s) && !/trans|gear|diff/.test(s) && (k === 'capacity' || /capacit|quantit|fill/.test(s))],
  ['transType', 'Transmission fluid', (s, k) => /trans|atf|cvt|mtf|dct|gearbox/.test(s) && k !== 'capacity' && !/capacit|quantit|fill|drain/.test(s)],
  ['transCap', 'Transmission fluid capacity', (s, k) => /trans|atf|cvt|mtf|dct|gearbox/.test(s) && (k === 'capacity' || /capacit|quantit|fill|drain/.test(s))],
  ['wheel', 'Wheel lug nut torque', (s, k) => /wheel|lug/.test(s) && (k === 'torque' || /torque/.test(s))],
];
export async function quickSpecs(input: { vehicle: string; vin: string; fresh?: boolean }): Promise<Row> {
  const g = await guideFor({ vehicle: input.vehicle, vin: input.vin, job: QUICK_JOB, note: QUICK_NOTE, fresh: input.fresh });
  const specs = ((g.specs ?? []) as Row[]).map((x) => ({ ...x, s: String(x.item ?? '').toLowerCase(), k: String(x.kind ?? '').toLowerCase() }) as Row & { s: string; k: string });
  const rows = QUICK_KINDS.map(([key, label, test]) => {
    const hits = specs.filter((x) => test(x.s, x.k)).sort((a, b) => Number(Boolean(b.confirmed)) - Number(Boolean(a.confirmed)));
    const ok = hits.filter((x) => x.confirmed && String(x.value ?? '').trim());
    // Confirmed values only; several are kept when they differ (drain-and-refill vs total, front vs rear).
    const values = [...new Map(ok.map((x) => [String(x.value).trim(), { item: String(x.item), value: String(x.value).trim() }])).values()].slice(0, 3);
    return { key, label, values, confirmed: values.length > 0 };
  });
  return { vehicle: g.vehicle, engine: g.engine, rows, madeAt: g.madeAt, cached: g.cached ?? undefined };
}
