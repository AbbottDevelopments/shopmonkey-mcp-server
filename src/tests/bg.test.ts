// BG Platinum fuel service jobs follow BG's own instructions for the engine.
import { it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isBgFuelJob, parseIndex, matchEngine, pageText, bgProcedure, _resetBg, BG_INDEX } from '../tech/bg.js';
import { guideFor, _resetGuides } from '../tech/guide.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.ANTHROPIC_API_KEY; _resetBg(); });

// The shape of BG's index: an engine name, then "instructions" and sometimes "video" links.
const INDEX = `<html><body><nav><a href="https://www.bgprod.com/reference/platref/">BG Platinum</a></nav>
<h2>BMW</h2><p>BMW 1.5L (B38) GDI Engines <a href="https://www.bgprod.com/reference/bmw-1-5l-b38-gdi-engines/">instructions</a> | <a href="https://www.bgprod.com/reference/bmw-1-5l-b38-gdi-engines-video/">video</a></p>
<p>BMW 2.0L (B46/B48) GDI Engines <a href="https://www.bgprod.com/reference/bmw-2-0l-b46-b48-gdi-engines/">instructions</a></p>
<h2>Honda/Acura</h2><p><a href="/reference/honda-1-5l-turbo-gdi-engines/">instructions</a></p><p><a href="/reference/honda-2-4l-gdi-engines">instructions</a></p>
<h2>Toyota/Lexus</h2><p><a href="https://www.bgprod.com/reference/toyota-2-5l-hybrid-engines">instructions</a></p><p><a href="https://www.bgprod.com/reference/toyota-2-5l-d-4s-engines/">instructions</a></p>
<h2>Volkswagen/Audi</h2><p><a href="https://www.bgprod.com/reference/vw-audi-2-0l-tsi-gdi-engines/">instructions</a></p><footer>BG Products, Wichita KS</footer></body></html>`;
const PAGE = `<html><head><script>var x=1</script></head><body><header><nav>Products Services</nav></header><a class="skip" href="#content">Skip</a>
<main id="content"><h1>BMW 1.5L (B38) GDI Engines</h1><h2>BG Platinum&reg; Fuel System Service</h2><img src="a.jpg" alt="BG AE04 Intake Adaptor">
<ol><li>Add BG Platinum 44K to the fuel tank.</li><li>Install the AE04 Intake Adaptor (PN E101-2034) on the vacuum line behind the throttle body.</li>
<li>Run each 22 oz can for 35&ndash;50 minutes, snap-revving three times every 45 seconds.</li></ol></main><footer>Contact us</footer></body></html>`;

function fakeBg(extra?: (u: string, init?: RequestInit) => Response | undefined) {
  const hits: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input); hits.push(u);
    const x = extra?.(u, init); if (x) return x;
    if (u === BG_INDEX) return new Response(INDEX);
    if (u.includes('bgprod.com/reference/')) return new Response(PAGE);
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return hits;
}

it('knows which jobs use the BG fuel service tool', () => {
  for (const j of ['BG Platinum fuel service', 'BG carbon clean', 'BG induction service', 'BG fuel system service', 'BG GDI intake valve clean']) assert.ok(isBgFuelJob(j), j);
  for (const j of ['BG Engine & Fuel kit', 'BG Engine Plus', 'Oil change', 'Fuel pump replacement', 'Carbon clean']) assert.ok(!isBgFuelJob(j), j);
});

it('reads BG’s list of engine pages, without the videos', () => {
  const e = parseIndex(INDEX);
  assert.deepEqual(e.map((x) => x.slug), ['bmw-1-5l-b38-gdi-engines', 'bmw-2-0l-b46-b48-gdi-engines', 'honda-1-5l-turbo-gdi-engines', 'honda-2-4l-gdi-engines', 'toyota-2-5l-hybrid-engines', 'toyota-2-5l-d-4s-engines', 'vw-audi-2-0l-tsi-gdi-engines']);
  assert.equal(e[2].url, 'https://www.bgprod.com/reference/honda-1-5l-turbo-gdi-engines/');
});

it('matches the engine by make group and size, and never guesses across sizes', () => {
  const e = parseIndex(INDEX);
  const pick = (v: string, eng: string) => matchEngine(e, v, eng).map((x) => x.slug);
  assert.deepEqual(pick('2019 BMW X1', '1.5L L3 Turbo B38'), ['bmw-1-5l-b38-gdi-engines']);
  assert.deepEqual(pick('2018 Acura RDX', '2.4L L4'), ['honda-2-4l-gdi-engines'], 'Acura uses the Honda pages');
  assert.deepEqual(pick('2020 Toyota Camry Hybrid', '2.5L L4'), ['toyota-2-5l-hybrid-engines']);
  assert.deepEqual(pick('2020 Toyota Camry', '2.5L L4'), ['toyota-2-5l-d-4s-engines']);
  assert.deepEqual(pick('2021 Audi A4', '2.0L L4 Turbo TFSI'), ['vw-audi-2-0l-tsi-gdi-engines']);
  assert.deepEqual(pick('2019 BMW X3', '3.0L L6 Turbo'), [], 'no 3.0L BMW page: no match');
  assert.deepEqual(pick('2022 Tesla Model 3', ''), []);
});

it('turns a BG page into plain steps', () => {
  const t = pageText(PAGE);
  assert.match(t, /## BMW 1\.5L \(B38\) GDI Engines/);
  assert.match(t, /\[photo: BG AE04 Intake Adaptor\]/);
  assert.match(t, /- Install the AE04 Intake Adaptor \(PN E101-2034\)/);
  assert.match(t, /35-50 minutes/);
  assert.doesNotMatch(t, /var x|Products Services|Contact us/);
});

it('fetches BG pages once a week at most', async () => {
  process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'bg-'));
  const hits = fakeBg();
  const a = await bgProcedure('2019 BMW X1', '1.5L B38');
  assert.equal(a.found?.url, 'https://www.bgprod.com/reference/bmw-1-5l-b38-gdi-engines/');
  await bgProcedure('2019 BMW X1', '1.5L B38');
  assert.equal(hits.length, 2, 'index and page, each once');
  assert.match((await bgProcedure('2019 BMW X3', '3.0L')).why ?? '', /no Platinum fuel service page/);
});

it('writes BG jobs from BG’s instructions, and BG’s values count as confirmed', async () => {
  process.env.ANTHROPIC_API_KEY = 'k'; process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'bgg-')); _resetGuides();
  let prompt = '';
  const reply = { title: 'BG Platinum fuel service', sections: [{ title: 'Service', steps: [{ text: 'Run each can for 35-50 minutes', spec: 's1' }] }],
    specs: [{ id: 's1', item: 'Run time per can', kind: 'time', value: '35-50 min', sources: [{ url: 'shop:bg' }] }, { id: 's2', item: 'Throttle body bolts', kind: 'torque', value: '10 N·m', sources: [{ url: 'https://made-up.example/x' }] }] };
  fakeBg((u, init) => {
    if (!u.includes('anthropic')) return undefined;
    prompt = String(((JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0]).content);
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(reply) }] }));
  });
  const g = await guideFor({ vehicle: '2019 BMW X1 xDrive28i', vin: '', job: 'BG Platinum fuel service' });
  assert.match(prompt, /BG PLATINUM FUEL SERVICE/);
  assert.match(prompt, /AE04 Intake Adaptor \(PN E101-2034\)/);
  const specs = g.specs as Array<{ id: string; confirmed: boolean }>;
  assert.equal(specs.find((x) => x.id === 's1')!.confirmed, true, 'BG’s own run time is confirmed by BG’s page');
  assert.equal(specs.find((x) => x.id === 's2')!.confirmed, false, 'anything else still needs two real sources');
  assert.equal(g.bgLink, 'https://www.bgprod.com/reference/bmw-1-5l-b38-gdi-engines/');

  // No BG page for the engine: the guide maker is told not to invent BG's steps.
  _resetGuides();
  await guideFor({ vehicle: '2019 BMW X3 3.0L', vin: '', job: 'BG carbon clean' });
  assert.match(prompt, /Do NOT write BG's procedure from memory/);
  assert.doesNotMatch(prompt, /BG's instructions:\n/);

  // Engine size unknown: both BMW pages are given and the tech is asked to confirm which applies.
  _resetGuides();
  await guideFor({ vehicle: '2019 BMW X3', vin: '', job: 'BG induction service' });
  assert.match(prompt, /More than one BG engine page could fit/);
});

it('when BG turns our server away, the guide maker opens BG’s pages itself (BG’s site only)', async () => {
  process.env.ANTHROPIC_API_KEY = 'k'; process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'bgf-')); _resetGuides();
  const page = 'https://www.bgprod.com/reference/bmw-1-5l-b38-gdi-engines/';
  let req: { tools: Array<Record<string, unknown>>; messages: { content: string }[] } | undefined, beta = '';
  const reply = { title: 'BG Platinum fuel service', sections: [{ title: 'Service', steps: [{ text: 'Run each can 35-50 minutes', spec: 's1' }] }],
    specs: [{ id: 's1', item: 'Run time per can', kind: 'time', value: '35-50 min', sources: [{ url: page }] }, { id: 's2', item: 'Made up', kind: 'torque', value: '9 N·m', sources: [{ url: 'https://www.bgprod.com/reference/never-fetched/' }] }] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input);
    if (u.includes('bgprod.com')) return new Response('Forbidden', { status: 403 });
    if (!u.includes('anthropic')) return new Response('{}', { status: 404 });
    req = JSON.parse(String(init?.body)); beta = String((init?.headers as Record<string, string>)['anthropic-beta'] ?? '');
    return new Response(JSON.stringify({ content: [
      { type: 'server_tool_use', id: 'f1', name: 'web_fetch', input: { url: page } },
      { type: 'web_fetch_tool_result', tool_use_id: 'f1', content: { type: 'web_fetch_result', url: page, content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'steps' } } } },
      { type: 'text', text: JSON.stringify(reply) }] }));
  }) as typeof fetch;
  const g = await guideFor({ vehicle: '2019 BMW X1', vin: '', job: 'BG fuel system service' });
  assert.equal(beta, 'web-fetch-2025-09-10');
  const tool = req!.tools.find((t) => t.name === 'web_fetch')!;
  assert.deepEqual(tool.allowed_domains, ['bgprod.com']);
  assert.match(req!.messages[0].content, /Use web_fetch to open BG's list/);
  const specs = g.specs as Array<{ id: string; confirmed: boolean }>;
  assert.equal(specs.find((x) => x.id === 's1')!.confirmed, true, 'a BG page it actually opened confirms BG’s values');
  assert.equal(specs.find((x) => x.id === 's2')!.confirmed, false, 'a BG link it never opened does not');
  assert.equal(g.bgLink, 'https://www.bgprod.com/reference/bmw-1-5l-b38-gdi-engines', 'techs get a button to the BG page it used');
});
