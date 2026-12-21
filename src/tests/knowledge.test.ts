import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as kb from '../tools/knowledge.js';

const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);
let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'smkb-')); process.env.DATA_DIR = dir; kb._resetKnowledge([]); });
afterEach(() => { delete process.env.DATA_DIR; });

const guide = [
  'BRAKES',
  'Front pads and rotors, most cars: 1.5 h. Trucks and SUVs over 6,000 lb: 2.0 h.',
  'Rogue 2014-2020 front pads ACT1737 cost $60.56.',
  '',
  'FLUIDS',
  'Brake fluid flush: 1.0 h, DOT 3 or DOT 4 per manufacturer, 1 L.',
  'Diagnostic fee: $180 first hour, credited toward repair if approved same day.',
].join('\n');

describe('knowledge base', () => {
  it('splits long text into chunks at paragraph breaks', () => {
    const long = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ` + 'x'.repeat(100)).join('\n\n');
    const chunks = kb.chunkText(long);
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every((c) => c.length <= 1500));
    assert.equal(chunks.join('').replace(/\s/g, '').length, long.replace(/\s/g, '').length);
  });

  it('adds, appends, lists, searches and deletes, saving to DATA_DIR', async () => {
    const add = parse(await kb.handlers.add_knowledge_document({ title: 'Shop price guide 2026', category: 'Pricing guide', text: guide, sourceName: 'guide.pdf', notes: 'Use for brakes' }));
    assert.equal(add.saved, true);
    const id = add.document.id;
    await kb.handlers.add_knowledge_document({ documentId: id, text: 'TIMING BELTS\nWater pump always replaced with timing belt.' });

    const list = parse(await kb.handlers.list_knowledge({}));
    assert.equal(list.total, 1);
    assert.equal(list.documents[0].category, 'Pricing guide');
    assert.equal(list.storage, undefined);

    const s1 = parse(await kb.handlers.search_knowledge({ query: 'front brake pads Rogue' }));
    assert.ok(s1.matches >= 1);
    assert.match(s1.results[0].text, /ACT1737/);
    assert.equal(s1.results[0].document, 'Shop price guide 2026');

    const s2 = parse(await kb.handlers.search_knowledge({ query: 'ACT1737' }));
    assert.equal(s2.matches, 1);

    const s3 = parse(await kb.handlers.search_knowledge({ query: 'water pump timing belt' }));
    assert.ok(s3.matches >= 1);

    const saved = JSON.parse(readFileSync(path.join(dir, 'knowledge.json'), 'utf8'));
    assert.equal(saved.docs.length, 1);

    const del = parse(await kb.handlers.delete_knowledge_document({ id }));
    assert.equal(del.deleted, true);
    assert.equal(parse(await kb.handlers.list_knowledge({})).total, 0);
  });

  it('filters by category and rejects oversize or empty text', async () => {
    await kb.handlers.add_knowledge_document({ title: 'Policy', category: 'Shop policy', text: 'Diagnostic fee $180, credited toward repair.' });
    await kb.handlers.add_knowledge_document({ title: 'Prices', category: 'Pricing guide', text: 'Diagnostic scan tool rental $50.' });
    const r = parse(await kb.handlers.search_knowledge({ query: 'diagnostic fee', category: 'Shop policy' }));
    assert.ok(r.results.every((x: { category: string }) => x.category === 'Shop policy'));
    assert.ok((await kb.handlers.add_knowledge_document({ text: '   ' })).isError);
    assert.ok((await kb.handlers.add_knowledge_document({ text: 'x'.repeat(60_001) })).isError);
    assert.ok((await kb.handlers.add_knowledge_document({ documentId: 'nope', text: 'hi' })).isError);
  });
});
