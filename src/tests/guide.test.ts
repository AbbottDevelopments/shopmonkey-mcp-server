import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseGuide, guideFor, guideKey, _resetGuides, checkSpecs, scrubSpecs, jobKey, bankedSpecs, _resetBank } from '../tech/guide.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.ANTHROPIC_API_KEY; });

const reply = { title: 'Lower oil pan reseal', summary: 'Easy', confirmFirst: ['Lower or upper pan?'], tools: ['10 mm socket'], parts: ['FIPG'], safety: [],
  sections: [{ title: 'Remove', steps: [{ text: 'Drain the oil', tip: 'Warm it first' }, 'Remove the skid plate'] }], specs: [{ id: 's1', item: 'Pan bolts', value: '7 N·m', sources: [{ title: 'A', url: 'https://a.com/x' }] }], finalChecks: ['No leaks'] };

describe('repair guides', () => {
  it('parses the guide and keeps it tidy', () => {
    const g = parseGuide('Sure: ' + JSON.stringify(reply));
    assert.equal(g.title, 'Lower oil pan reseal');
    assert.equal((g.sections as Array<{ steps: unknown[] }>)[0].steps.length, 2);
    assert.throws(() => parseGuide('{"sections":[]}'), /empty/);
  });

  it('writes a guide once and serves the same vehicle and job from the cache', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'; process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'guide-'));
    _resetGuides();
    let claude = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      if (String(input).includes('anthropic')) { claude++; return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(reply) }] })); }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const a = await guideFor({ vehicle: '1997 Toyota 4Runner SR5', vin: '', job: 'Oil pan reseal' });
    const b = await guideFor({ vehicle: '1997 Toyota 4Runner SR5', vin: '', job: 'oil pan  reseal' });
    assert.equal(claude, 1);
    assert.equal(b.cached, true);
    assert.equal(a.title, b.title);
    assert.equal(guideKey('1997 Toyota 4Runner SR5', '', 'Oil pan reseal'), guideKey('1997 toyota 4runner sr5', '', 'oil-pan reseal'));
  });

  it('confirms a spec only with two different real sources', () => {
    const g = parseGuide(JSON.stringify({ title: 't', sections: [{ title: 'Install', steps: [{ text: 'Torque pan bolts to 7 N·m', spec: 's1' }, { text: 'Fill with 4.5 L 0W-20', spec: 's2' }, { text: 'Torque drain plug', spec: 's3' }, { text: 'Fit wheel', spec: 's4' }] }],
      parts: ['0W-20 oil, 4.4 qt', '12 mm socket'],
      specs: [
        { id: 's1', item: 'Pan bolts', value: '10 N·m', sources: [{ title: 'Toyota', url: 'https://www.toyota.com/a#top' }, { title: 'Parts', url: 'https://parts.example.ca/b' }] },
        { id: 's2', item: 'Oil', value: '0W-20, 4.4 L', sources: [{ title: 'One', url: 'https://a.com/1' }, { title: 'Same site', url: 'https://a.com/2' }] },
        { id: 's3', item: 'Drain plug', value: '40 N·m', sources: [{ url: 'https://made-up.com/x' }, { url: 'shop:fluids' }] },
        { id: 's4', item: 'Lug nuts', value: '103 N·m', conflict: 'one says 103, one 108', sources: [{ url: 'https://toyota.com/a' }, { url: 'shop:fluids' }] },
      ] }));
    const out = checkSpecs(g, new Set(['https://toyota.com/a', 'https://parts.example.ca/b', 'https://a.com/1', 'https://a.com/2']), new Set(['shop:fluids']));
    const specs = out.specs as Array<{ confirmed: boolean; value: string; siteCount: number }>;
    assert.deepEqual(specs.map((x) => x.confirmed), [true, false, false, false]); // 2 sites / same site twice / invented URL / sources disagree
    assert.equal(specs[0].value, '10 N·m');
    assert.equal(specs[1].value, ''); // never shown when not confirmed
    assert.equal(specs[2].siteCount, 1); // the made-up URL was dropped, only shop data left
    const steps = (out.sections as Array<{ steps: Array<{ text: string; spec?: { confirmed: boolean; value: string } }> }>)[0].steps;
    assert.doesNotMatch(steps[0].text + steps[1].text, /N·m|4\.5|0W-20/);
    assert.equal(steps[0].spec?.value, '10 N·m');
    assert.equal(steps[1].spec?.confirmed, false);
    assert.deepEqual(out.parts, ['(see spec) oil, (see spec) ', '12 mm socket']);
    assert.equal(out.confirmedCount, 1);
  });

  it('scrubs spec numbers but keeps socket sizes', () => {
    assert.equal(scrubSpecs('Remove 4 x 12 mm bolts'), 'Remove 4 x 12 mm bolts');
    assert.match(scrubSpecs('Torque to 80 ft-lb then 90°'), /^Torque to \(see spec\) then \(see spec\)/);
    assert.doesNotMatch(scrubSpecs('Add 5.7 quarts of 5W-30 at 30 psi, 25-30 Nm'), /\d/);
  });

  it('treats the same job in different words as one job', () => {
    assert.equal(jobKey('Replace front brake pads & rotors'), jobKey('Front Brake Pads and Rotors - Replacement'));
    assert.equal(jobKey('R&R front CV axle'), jobKey('Front CV axle replace'));
    assert.notEqual(jobKey('Front brake pads'), jobKey('Rear brake pads'));
  });

  it('banks confirmed specs and reuses them on the next job for the same vehicle', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'; process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'guide-'));
    _resetGuides(); _resetBank();
    const asks: string[] = [];
    const lug = { id: 's1', kind: 'torque', item: 'Lug nuts', value: '103 N·m', sources: [{ title: 'A', url: 'https://a.com/lug' }, { title: 'B', url: 'https://b.ca/lug' }] };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes('anthropic')) return new Response('{}', { status: 404 });
      asks.push(String(init?.body));
      const second = asks.length > 1; // second job: no web search, it reuses the banked spec
      return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [
        ...(second ? [] : [{ type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://a.com/lug' }, { type: 'web_search_result', url: 'https://b.ca/lug' }] }]),
        { type: 'text', text: JSON.stringify({ title: 't', sections: [{ title: 'Install', steps: [{ text: 'Torque lug nuts', spec: 's1' }] }], specs: [lug] }) }] }));
    }) as typeof fetch;
    const a = await guideFor({ vehicle: '2015 Honda Civic', vin: '', job: 'Front brake pads' });
    assert.equal(((a.specs as Array<{ confirmed: boolean }>)[0]).confirmed, true);
    assert.equal((await bankedSpecs('2015 Honda Civic', '')).length, 1);
    const b = await guideFor({ vehicle: '2015 Honda Civic', vin: '', job: 'Front strut' });
    assert.match(asks[1], /Already confirmed for this vehicle/);
    assert.equal(((b.specs as Array<{ confirmed: boolean }>)[0]).confirmed, true); // banked sources still count
    assert.equal(b.reusedSpecs, 1);
  });

  it('asks again when the reply is cut off, keeping the research', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'; process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'guide-'));
    _resetGuides(); _resetBank();
    let calls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      if (!String(input).includes('anthropic')) return new Response('{}', { status: 404 });
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ stop_reason: 'max_tokens', content: [{ type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://a.com/x' }, { type: 'web_search_result', url: 'https://b.com/x' }] }, { type: 'text', text: '{"title":"cut' }] }));
      return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ title: 'Oil pan', sections: [{ title: 'Install', steps: [{ text: 'Torque bolts', spec: 's1' }] }], specs: [{ id: 's1', item: 'Pan bolts', value: '10 N·m', sources: [{ url: 'https://a.com/x' }, { url: 'https://b.com/x' }] }] }) }] }));
    }) as typeof fetch;
    const g = await guideFor({ vehicle: '1997 Toyota 4Runner', vin: '', job: 'Oil pan reseal' });
    assert.equal(calls, 2);
    assert.equal(g.title, 'Oil pan');
    assert.equal(((g.specs as Array<{ confirmed: boolean }>)[0]).confirmed, true); // sources from the cut-off round still count
  });

  it('shows a time saver only with two different real sources', () => {
    const g = parseGuide(JSON.stringify({ title: 't', sections: [{ title: 'Remove', steps: ['Remove arm'] }], shortcuts: [
      { tip: 'Reach the rear bolt from the wheel well with a swivel', step: 'Remove arm', saves: '~30 min', sources: [{ url: 'https://forum.a.com/t/1' }, { url: 'https://videos.b.com/w' }] },
      { tip: 'Skip the alignment', sources: [{ url: 'https://forum.a.com/t/2' }] },
    ] }));
    const out = checkSpecs(g, new Set(['https://forum.a.com/t/1', 'https://videos.b.com/w', 'https://forum.a.com/t/2']), new Set());
    const s = out.shortcuts as Array<{ tip: string; saves: string }>;
    assert.equal(s.length, 1);
    assert.match(s[0].tip, /wheel well/);
  });
});
