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

describe('3D walkthrough shapes', () => {
  it('keeps extrude, lathe and tube shapes and attaches details to their parent', () => {
    const m = cleanModel({ parts: [
      { id: 'pan', shape: 'extrude', profile: [[-0.3, 0], [0.3, 0], [0.28, -0.1], [-0.28, -0.1]], depth: 0.4 },
      { id: 'bolt', shape: 'cylinder', size: [0.012, 0.02], parent: 'pan', label: false },
      { id: 'rotor', shape: 'lathe', profile: [[0.02, 0], [0.15, 0], [0.15, 0.03]] },
      { id: 'hose', shape: 'tube', path: [[0, 0, 0], [0.2, 0.1, 0]], radius: 0.01 },
      { id: 'bad', shape: 'extrude', profile: [[0, 0]] },
      { id: 'orphan', shape: 'box', parent: 'later' },
    ], steps: [{ text: 'x', focus: ['pan'] }] }, 1) as { parts: Array<Record<string, unknown>> };
    const by = Object.fromEntries(m.parts.map((p) => [p.id, p]));
    assert.equal(by.pan.shape, 'extrude'); assert.equal((by.pan.profile as unknown[]).length, 4);
    assert.equal(by.bolt.parent, 'pan'); assert.equal(by.bolt.label, false);
    assert.equal(by.rotor.shape, 'lathe'); assert.equal(by.hose.shape, 'tube');
    assert.equal(by.bad.shape, 'box', 'too few points falls back to a box');
    assert.equal(by.orphan.parent, undefined);
  });
});

import { extractModel } from '../tech/model3d.js';
describe('reading the 3D reply', () => {
  it('finds the scene JSON among prose, citations and stray braces', () => {
    const txt = 'Checked {the pan}. Here it is: {"title":"x","parts":[{"id":"a","name":"{odd}"}],"steps":[]} done';
    assert.deepEqual(extractModel(txt)?.parts, [{ id: 'a', name: '{odd}' }]);
    assert.equal(extractModel('{"parts":[{"id":"a"}'), undefined, 'cut off');
  });
});

describe('CAD-style parts', () => {
  it('maps materials to CAD colours, keeps hex fasteners and accent parts', () => {
    const m = cleanModel({ parts: [
      { id: 'pan', shape: 'box', material: 'Steel', accent: true },
      { id: 'b', shape: 'hex', size: [0.014, 0.008], material: 'black steel', parent: 'pan' },
      { id: 'x', shape: 'box', material: 'unobtainium', color: '#123456' },
    ], steps: [{ text: 'x' }] }, 1) as { parts: Array<Record<string, unknown>> };
    assert.equal(m.parts[0].color, '#9aa1a9'); assert.equal(m.parts[0].metal, true); assert.equal(m.parts[0].accent, true);
    assert.equal(m.parts[1].shape, 'hex');
    assert.equal(m.parts[2].color, '#123456');
  });
});

describe('part library', () => {
  it('keeps known library parts with clamped params and turns unknown kinds into boxes', () => {
    const m = cleanModel({ parts: [
      { id: 'axle', shape: 'lib', kind: 'cv_axle', params: { length: 0.72, shaft: 0.026, evil: 5 } },
      { id: 'x', shape: 'lib', kind: 'flux_capacitor' },
      { id: 'r', shape: 'lib', kind: 'brake_rotor', params: { studs: 99 } },
    ], steps: [{ text: 'x' }] }, 1) as { parts: Array<Record<string, unknown>> };
    assert.equal(m.parts[0].kind, 'cv_axle'); assert.deepEqual(m.parts[0].params, { length: 0.72, shaft: 0.026 });
    assert.equal(m.parts[1].shape, 'box');
    assert.deepEqual(m.parts[2].params, { studs: 12 });
  });
});

describe('part design variants', () => {
  it('keeps a known variant for the part and drops unknown ones', async () => {
    const { cleanModel } = await import('../tech/model3d.js');
    const m = cleanModel({ parts: [
      { id: 'a', name: 'Front lower link', shape: 'lib', kind: 'control_arm', params: { variant: 'link_bj', length: 0.35 }, position: [0, 0, 0] },
      { id: 'b', name: 'Caliper', shape: 'lib', kind: 'caliper', params: { variant: 'fixed', pistons: 6 }, position: [0, 0, 0] },
      { id: 'c', name: 'Filter', shape: 'lib', kind: 'oil_filter', params: { variant: 'banana' }, position: [0, 0, 0] },
    ], steps: [{ text: 'Remove', focus: ['a'] }] }, 1);
    const ps = m.parts as Array<{ params?: Record<string, unknown> }>;
    assert.equal(ps[0].params?.variant, 'link_bj');
    assert.equal(ps[1].params?.pistons, 6);
    assert.equal(ps[2].params?.variant, undefined);
  });
});
