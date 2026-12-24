import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseGuide, guideFor, guideKey, _resetGuides } from '../tech/guide.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.ANTHROPIC_API_KEY; });

const reply = { title: 'Lower oil pan reseal', summary: 'Easy', confirmFirst: ['Lower or upper pan?'], tools: ['10 mm socket'], parts: ['FIPG'], safety: [],
  sections: [{ title: 'Remove', steps: [{ text: 'Drain the oil', tip: 'Warm it first' }, 'Remove the skid plate'] }], specs: [{ item: 'Pan bolts', value: '~7 N·m', source: 'estimate - verify' }], finalChecks: ['No leaks'] };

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
});
