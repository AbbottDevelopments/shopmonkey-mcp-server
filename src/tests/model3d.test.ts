import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cleanModel, modelFor, _resetModels } from '../tech/model3d.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.ANTHROPIC_API_KEY; });
const raw = {
  title: 'Lower oil pan', camera: [2, 1.5, 2],
  parts: [{ id: 'block', name: 'Engine block', shape: 'box', size: [1, 0.6, 0.6], position: [0, 0.9, 0], color: '#6b6f76', metal: true },
    { id: 'pan', name: 'Lower pan', shape: 'box', size: [0.6, 0.12, 0.45], position: [0, 0.5, 0], color: '#c9a227' },
    { id: 'bad', shape: 'teapot', size: [99, 99, 99], position: [50, 0, 0], color: 'red' }],
  steps: [{ text: 'Remove the pan', focus: ['pan', 'ghost'], actions: [{ part: 'pan', move: [0, 0.1, 0] }, { part: 'ghost', hide: true }] }],
};

describe('3D walkthroughs', () => {
  it('keeps only valid shapes, sizes, colours and part references', () => {
    const m = cleanModel(raw, 1) as { parts: Array<Record<string, unknown>>; steps: Array<{ focus: string[]; actions: unknown[] }> };
    assert.equal(m.parts[2].shape, 'box');
    assert.deepEqual(m.parts[2].size, [3, 3, 3]);
    assert.deepEqual(m.parts[2].position, [3, 0, 0]);
    assert.equal(m.parts[2].color, '#9aa0a8');
    assert.deepEqual(m.steps[0].focus, ['pan']);
    assert.equal(m.steps[0].actions.length, 1);
  });

  it('builds a model once and serves it from the store after that', async () => {
    process.env.ANTHROPIC_API_KEY = 'k'; process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'm3d-'));
    _resetModels();
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(raw) }] })); }) as typeof fetch;
    const guide = { vehicle: '1997 Toyota 4Runner', job: 'Oil pan', sections: [{ steps: [{ text: 'Remove the pan' }] }] };
    const [a, b] = await Promise.all([modelFor('k1', guide), modelFor('k1', guide)]);
    const c = await modelFor('k1', guide);
    assert.equal(calls, 1);
    assert.equal(c.cached, true);
    assert.deepEqual(a.parts, b.parts);
  });
});
