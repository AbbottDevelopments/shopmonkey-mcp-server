// BG Platinum fuel service jobs follow BG Products' own published instructions for the engine
// (https://www.bgprod.com/reference/platref/, one public page per engine family). The guide maker gets
// the matching page as its procedure; when no page matches the engine it must not invent BG steps.

import { promises as fs } from 'node:fs';
import path from 'node:path';

export const BG_INDEX = 'https://www.bgprod.com/reference/platref/';
export const BG_SOURCE = 'shop:bg';
const WEEK = 7 * 86400_000;
const UA = { 'User-Agent': 'Mozilla/5.0 (TJ Auto Group tech tool; +https://tjautorichmond.ca)', Accept: 'text/html' };

type Row = Record<string, unknown>;
export interface BgEntry { url: string; slug: string; name: string }
export interface BgProcedure { url: string; name: string; text: string; candidates: string[] }

/** A job that uses the BG Platinum fuel service tool (not the pour-in kits). */
export function isBgFuelJob(job: string): boolean {
  const j = job.toLowerCase();
  if (!/\bbg\b/.test(j)) return false;
  return /platinum|carbon|induction|intake (clean|service)|air intake|fuel (system )?(service|clean)|valve clean|combustion|gdi|throttle body|decarb/.test(j);
}

/* ---- the index of engine pages ---- */
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;|&lsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"').replace(/&reg;|&#174;/g, '').replace(/&trade;|&#8482;/g, '')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&ndash;|&#8211;/g, '-').replace(/&mdash;|&#8212;/g, '-').replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)));
const strip = (s: string) => decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Every engine instructions page linked from BG's index (video pages left out). */
export function parseIndex(html: string): BgEntry[] {
  const out = new Map<string, BgEntry>();
  const re = /<a\b[^>]*href=["']([^"']*\/reference\/([A-Za-z0-9-]+)\/?)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const slug = m[2].toLowerCase(), text = strip(m[3]);
    if (slug === 'platref' || slug.endsWith('-video') || /video/i.test(text) || !/engine/.test(slug)) continue;
    const url = new URL(m[1], BG_INDEX).toString();
    const name = text && !/^instructions?$/i.test(text) ? text : slug.replace(/-/g, ' ');
    if (!out.has(slug)) out.set(slug, { url, slug, name });
  }
  return [...out.values()];
}

/* ---- matching a vehicle's engine to a page ---- */
const GROUPS: [string, string[]][] = [
  ['bmw', ['bmw']], ['cdjr', ['cdjr', 'chrysler', 'dodge', 'jeep', 'ram', 'fiat']], ['ford', ['ford', 'lincoln', 'mercury', 'ecoboost']],
  ['gm', ['gm', 'chevrolet', 'chevy', 'gmc', 'buick', 'cadillac']], ['honda', ['honda', 'acura']], ['nissan', ['nissan', 'infiniti']],
  ['jlr', ['jaguar', 'land', 'rover', 'jlr', 'range']], ['hyundai', ['kia', 'hyundai', 'genesis']], ['mazda', ['mazda']],
  ['mercedes', ['mercedes', 'benz']], ['mini', ['mini']], ['mitsubishi', ['mitsubishi']], ['peugeot', ['peugeot']], ['porsche', ['porsche']],
  ['subaru', ['subaru']], ['toyota', ['toyota', 'lexus', 'scion']], ['vw', ['vw', 'volkswagen', 'audi']], ['volvo', ['volvo']],
];
const groupOf = (words: string[]) => GROUPS.find(([, a]) => words.some((w) => a.includes(w)))?.[0];
const litres = (s: string) => { const m = /(\d)[.-](\d)\s*l\b/i.exec(s) ?? /\b(\d)\.(\d)\s*t\b/i.exec(s); return m ? `${m[1]}.${m[2]}` : undefined; };

/** Pages that fit the vehicle's make and engine, best first. Displacement must match when it's known. */
export function matchEngine(entries: BgEntry[], vehicle: string, engine: string): BgEntry[] {
  const vWords = vehicle.toLowerCase().split(/[^a-z0-9]+/);
  const group = groupOf(vWords);
  if (!group) return [];
  const want = litres(engine) ?? litres(vehicle);
  const eng = `${engine} ${vehicle}`.toLowerCase();
  const scored = entries.map((e) => {
    const words = e.slug.split('-');
    if (groupOf(words.slice(0, 3)) !== group) return { e, s: -1 };
    const has = litres(e.slug.replace(/(\d)-(\d)l/, '$1.$2l'));
    if (want && has && has !== want) return { e, s: -1 };
    let s = 1 + (want && has === want ? 3 : 0);
    const code = words.find((w) => /^[a-z]{1,3}\d{2,3}[a-z]?$/.test(w) && !/^\d/.test(w));
    if (code && eng.includes(code)) s += 3;
    const hybridPage = words.includes('hybrid'), hybridCar = /hybrid/.test(eng);
    if (hybridPage !== hybridCar) s -= 2;
    if (/turbo|ecoboost|tsi|tfsi/.test(e.slug) && /turbo|ecoboost|tsi|tfsi|\d\.\dt\b/.test(eng)) s += 1;
    return { e, s };
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  if (!scored.length) return [];
  return scored.filter((x) => x.s === scored[0].s).slice(0, 3).map((x) => x.e);
}

/* ---- one engine page, as plain text ---- */
export function pageText(html: string): string {
  let h = html;
  const start = h.search(/id=["']content["']/i);
  if (start > 0) h = h.slice(start);
  const end = h.search(/<footer\b/i);
  if (end > 0) h = h.slice(0, end);
  h = h.replace(/<(script|style|svg|noscript|nav|header|form)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<img\b[^>]*alt=["']([^"']+)["'][^>]*>/gi, ' [photo: $1] ')
    .replace(/<li\b[^>]*>/gi, '\n- ').replace(/<h[1-6]\b[^>]*>/gi, '\n## ').replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/tr)\b[^>]*>/gi, '\n');
  return decode(h.replace(/<[^>]+>/g, ' ')).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, 14_000);
}

/* ---- fetching, with a week-long cache on the volume ---- */
const cacheFile = () => path.join(process.env.DATA_DIR || './data', 'bg-pages.json');
let cache: Record<string, { at: number; html: string }> | undefined;
async function getPage(url: string): Promise<string> {
  cache ??= await fs.readFile(cacheFile(), 'utf8').then((t) => JSON.parse(t) as typeof cache).catch(() => ({}));
  const hit = cache![url];
  if (hit && Date.now() - hit.at < WEEK) return hit.html;
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) { if (hit) return hit.html; throw new Error(`BG page ${r.status}`); }
  const html = await r.text();
  cache![url] = { at: Date.now(), html };
  await fs.mkdir(path.dirname(cacheFile()), { recursive: true }).catch(() => {});
  await fs.writeFile(cacheFile(), JSON.stringify(cache)).catch(() => {});
  return html;
}
export function _resetBg(): void { cache = undefined; }

/** At startup: read BG's list once and log how many engine pages were found (so a layout change shows up). */
export async function warmBg(): Promise<void> {
  try { process.stderr.write(`BG fuel service instructions: ${parseIndex(await getPage(BG_INDEX)).length} engine pages\n`); }
  catch (e) { process.stderr.write(`BG fuel service instructions: our server can't read BG's site (${e instanceof Error ? e.message : String(e)}), so guides open BG's pages through Claude's web fetch\n`); }
}

/** BG's procedure for this vehicle's engine, or undefined (with the reason) when none fits. */
export async function bgProcedure(vehicle: string, engine: string): Promise<{ found?: BgProcedure; why?: string; blocked?: boolean }> {
  try {
    const entries = parseIndex(await getPage(BG_INDEX));
    if (!entries.length) return { why: "BG's instructions list couldn't be read." };
    const hits = matchEngine(entries, vehicle, engine);
    if (!hits.length) return { why: `BG has no Platinum fuel service page that matches ${vehicle}${engine ? ` (${engine})` : ''}.` };
    const pages = await Promise.all(hits.map(async (e) => ({ e, text: pageText(await getPage(e.url)) })));
    const text = pages.map((p) => `=== ${p.e.name} (${p.e.url}) ===\n${p.text}`).join('\n\n').slice(0, 24_000);
    return { found: { url: hits[0].url, name: hits[0].name, text, candidates: hits.map((e) => e.name) } };
  } catch (e) {
    // BG's site turns away requests from servers: the guide maker then opens BG's pages itself (web fetch).
    return { blocked: true, why: `BG's instructions couldn't be fetched (${e instanceof Error ? e.message : String(e)}).` };
  }
}

/** What the guide maker is told for a BG job. */
export const BG_HOST = 'bgprod.com';
export function bgBrief(r: { found?: BgProcedure; why?: string; blocked?: boolean }): string {
  if (r.blocked) {
    return `\n\nBG PLATINUM FUEL SERVICE. This job uses the BG tool, so BG Products' official instructions ARE the procedure. Use web_fetch to open BG's list of engines at ${BG_INDEX}, find the instructions page for this vehicle's exact engine (make, size, engine code, turbo/hybrid), and fetch that page. If more than one page could fit, put "Confirm the engine against BG's instructions list" in confirmFirst.
Build the steps from BG's page: same order, same BG products, the adaptor and its part number, where it connects, run times, rev/idle instructions, and every warning. Don't add, skip or reorder BG's steps (shop safety basics are fine). Put the BG adaptor and products in tools/parts. For values taken from BG's page cite that page's URL: they count as confirmed. Anything not on BG's page follows the normal two-source rule.
If no BG page fits this engine, or the pages can't be opened, do NOT write BG's procedure from memory or other sites: put "Look this engine up in BG's Platinum Fuel Service instructions (bgprod.com/reference/platref) and follow BG's steps" first in confirmFirst, and keep the steps to safety, warm-up and checks that don't depend on BG's instructions.`;
  }
  if (r.found) {
    const several = r.found.candidates.length > 1;
    return `\n\nBG PLATINUM FUEL SERVICE. This job uses the BG tool, so BG Products' official instructions ARE the procedure (source id "${BG_SOURCE}").${several ? ` More than one BG engine page could fit (${r.found.candidates.join('; ')}): use the one that matches this vehicle's exact engine, and if you can't tell which, put "Confirm the engine against BG's instructions list" in confirmFirst.` : ''}
Build the steps from BG's page: same order, same BG products, the adaptor and its part number, where it connects, run times, rev/idle instructions, and every warning. Don't add, skip or reorder BG's steps (shop safety basics are fine). Put the BG adaptor and products in tools/parts. For values taken from this page (run times, RPM, can sizes, part numbers) cite {"url":"${BG_SOURCE}"}: they count as confirmed. Anything not on BG's page follows the normal two-source rule.
BG's instructions:\n${r.found.text}`;
  }
  return `\n\nBG PLATINUM FUEL SERVICE. This job uses the BG tool, but ${r.why} Do NOT write BG's procedure from memory or other sites. Put "Look this engine up in BG's Platinum Fuel Service instructions (bgprod.com/reference/platref) and follow BG's steps" first in confirmFirst, and keep the steps to safety, warm-up and checks that don't depend on BG's instructions.`;
}
