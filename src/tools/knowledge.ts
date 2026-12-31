// Knowledge base: pricing guides, labor guides, shop policies, specs and example
// estimates the shop uploads, stored as text and searched while building estimates.
//
// The Estimate desk page extracts text from PDFs, spreadsheets and photos and sends
// it here; large documents arrive in several add_knowledge_document calls (the
// first creates the document, later ones pass its id to append). Text is split
// into ~1,500-character chunks and searched by keyword.
//
// Stored as one JSON file in DATA_DIR next to the estimate library.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { tokens } from './history.js';

export const CATEGORIES = ['Pricing guide', 'Labor times', 'Shop policy', 'Specs and procedures', 'Example estimates', 'Other'] as const;

export interface KnowledgeDoc {
  id: string;
  title: string;
  category: string;
  sourceName?: string;
  notes?: string;
  addedAt: string;
  updatedAt: string;
  chars: number;
  chunks: string[];
}

const CHUNK = 1500;
const MAX_ADD = 60_000; // characters per add call
const MAX_DOC = 3_000_000;

const file = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'knowledge.json');
let cache: KnowledgeDoc[] | undefined;
let writing: Promise<void> = Promise.resolve();

export async function loadKnowledge(): Promise<KnowledgeDoc[]> {
  if (cache) return cache;
  try {
    const raw = JSON.parse(await fs.readFile(file(), 'utf8'));
    cache = Array.isArray(raw?.docs) ? (raw.docs as KnowledgeDoc[]) : [];
  } catch {
    cache = [];
  }
  return cache;
}

async function save(): Promise<void> {
  const docs = cache ?? [];
  writing = writing.then(async () => {
    const f = file();
    await fs.mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ version: 1, docs }));
    await fs.rename(tmp, f);
  });
  return writing;
}

/** Test hook. */
export function _resetKnowledge(docs: KnowledgeDoc[] = []): void { cache = docs; }

/** Split text into chunks of about CHUNK characters, breaking at blank lines, then lines, then spaces. */
export function chunkText(text: string): string[] {
  const clean = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const out: string[] = [];
  let rest = clean;
  while (rest.length > CHUNK) {
    let cut = rest.lastIndexOf('\n\n', CHUNK);
    if (cut < CHUNK * 0.5) cut = rest.lastIndexOf('\n', CHUNK);
    if (cut < CHUNK * 0.5) cut = rest.lastIndexOf(' ', CHUNK);
    if (cut < CHUNK * 0.5) cut = CHUNK;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

function summary(d: KnowledgeDoc) {
  return { id: d.id, title: d.title, category: d.category, sourceName: d.sourceName, notes: d.notes, addedAt: d.addedAt, updatedAt: d.updatedAt, chars: d.chars, chunks: d.chunks.length };
}

function storageNote() {
  return process.env.DATA_DIR ? undefined : 'Knowledge storage is temporary (DATA_DIR not set): add a Railway volume at /data and set DATA_DIR=/data.';
}

function json(payload: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

export function searchKnowledge(docs: KnowledgeDoc[], query: string, opts: { category?: string; limit?: number } = {}) {
  const q = tokens(query);
  if (!q.length) return [];
  // Numbers and part numbers matter in price guides; keep them as exact terms too.
  const exact = (query.match(/[A-Za-z]*\d[\w.-]*/g) ?? []).map((s) => s.toLowerCase());
  const hits: Array<{ doc: KnowledgeDoc; i: number; score: number }> = [];
  for (const d of docs) {
    if (opts.category && d.category !== opts.category) continue;
    const titleT = ' ' + tokens(`${d.title} ${d.notes ?? ''}`).join(' ') + ' ';
    d.chunks.forEach((c, i) => {
      const t = ' ' + tokens(c).join(' ') + ' ';
      const lower = c.toLowerCase();
      let score = 0;
      for (const w of q) if (t.includes(` ${w} `)) score += 1; else if (titleT.includes(` ${w} `)) score += 0.5;
      for (const e of exact) if (lower.includes(e)) score += 1;
      const need = q.length <= 2 ? q.length : Math.ceil(q.length * 0.5);
      if (score >= need) hits.push({ doc: d, i, score });
    });
  }
  hits.sort((a, b) => b.score - a.score || b.doc.updatedAt.localeCompare(a.doc.updatedAt));
  return hits.slice(0, Math.min(Math.max(opts.limit ?? 6, 1), 15)).map((h) => ({
    document: h.doc.title, category: h.doc.category, documentId: h.doc.id, part: `${h.i + 1} of ${h.doc.chunks.length}`, score: h.score, text: h.doc.chunks[h.i],
  }));
}

export const definitions: Tool[] = [
  {
    name: 'search_knowledge',
    description:
      "Search the shop's knowledge base: uploaded pricing guides, labor guides, shop policies, specs and example estimates. Returns the best-matching passages with the document they came from. " +
      'Use it when building any estimate (job + vehicle words, part numbers) and before web research; a price or time from the shop\'s own guide beats a web result.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Words to look for, e.g. "front brake pads Rogue", "diagnostic fee", "0W-20 per litre"' },
        category: { type: 'string', enum: [...CATEGORIES], description: 'Only search one kind of document' },
        limit: { type: 'number', description: 'Passages to return (default 6, max 15)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_knowledge',
    description: 'List the documents in the knowledge base (title, category, size, when added).',
    inputSchema: { type: 'object' as const, properties: { category: { type: 'string', enum: [...CATEGORIES] } } },
  },
  {
    name: 'add_knowledge_document',
    description:
      'Add a document to the knowledge base as text (the Estimate desk extracts text from PDFs, spreadsheets and photos). ' +
      `Up to ${MAX_ADD.toLocaleString()} characters per call: for longer documents, call once without documentId to create it, then again with the returned documentId to append the rest.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Document name, e.g. "Worldpac brake price list 2026"' },
        category: { type: 'string', enum: [...CATEGORIES] },
        text: { type: 'string', description: 'The document text (or the next part of it)' },
        sourceName: { type: 'string', description: 'Original file name' },
        notes: { type: 'string', description: 'What it is for, how to use it, e.g. "Use for brake part costs; prices are cost to shop"' },
        documentId: { type: 'string', description: 'To append to a document created by an earlier call' },
      },
      required: ['text'],
    },
  },
  {
    name: 'delete_knowledge_document',
    description: 'Remove a document from the knowledge base. Only when the user asks for that exact document to be removed.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string' } }, required: ['id'] },
  },
];

export const handlers: ToolHandlerMap = {
  async search_knowledge(args) {
    if (!args.query) return json({ error: 'query is required' }, true);
    const docs = await loadKnowledge();
    const results = searchKnowledge(docs, String(args.query), {
      category: typeof args.category === 'string' ? args.category : undefined,
      limit: args.limit !== undefined ? Number(args.limit) : undefined,
    });
    return json({ documents: docs.length, matches: results.length, results, note: docs.length ? undefined : 'The knowledge base is empty.' });
  },

  async list_knowledge(args) {
    const docs = await loadKnowledge();
    const rows = docs.filter((d) => !args.category || d.category === args.category);
    return json({ total: docs.length, documents: rows.map(summary), storage: storageNote() });
  },

  async add_knowledge_document(args) {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text.trim()) return json({ error: 'text is empty' }, true);
    if (text.length > MAX_ADD) return json({ error: `text is ${text.length} characters; send at most ${MAX_ADD} per call and append the rest with documentId` }, true);
    const docs = await loadKnowledge();
    const now = new Date().toISOString();
    let doc: KnowledgeDoc | undefined;
    if (args.documentId) {
      doc = docs.find((d) => d.id === String(args.documentId));
      if (!doc) return json({ error: `No document ${String(args.documentId)}` }, true);
      if (doc.chars + text.length > MAX_DOC) return json({ error: 'Document is too large; split it into several documents' }, true);
      doc.chunks.push(...chunkText(text));
      doc.chars += text.length;
      doc.updatedAt = now;
    } else {
      const category = CATEGORIES.includes(args.category as (typeof CATEGORIES)[number]) ? String(args.category) : 'Other';
      doc = {
        id: randomUUID(),
        title: String(args.title ?? args.sourceName ?? 'Untitled document').slice(0, 200),
        category,
        sourceName: typeof args.sourceName === 'string' ? args.sourceName.slice(0, 200) : undefined,
        notes: typeof args.notes === 'string' ? args.notes.slice(0, 1000) : undefined,
        addedAt: now,
        updatedAt: now,
        chars: text.length,
        chunks: chunkText(text),
      };
      docs.unshift(doc);
    }
    await save();
    return json({ saved: true, document: summary(doc), storage: storageNote() });
  },

  async delete_knowledge_document(args) {
    const docs = await loadKnowledge();
    const i = docs.findIndex((d) => d.id === String(args.id ?? ''));
    if (i < 0) return json({ error: 'No such document' }, true);
    const [gone] = docs.splice(i, 1);
    await save();
    return json({ deleted: true, title: gone.title });
  },
};
