// TJ Shop: the record store for the shop system built on the side (not connected yet).
// SQLite (built into Node 22, no extra packages). Every record is a JSON document with Shopmonkey v3
// field names, so the estimator and tech tool can later talk to this instead of Shopmonkey.

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Row = Record<string, unknown>;

/** Every kind of record the shop keeps. */
export const KINDS = [
  'customer', 'vehicle', 'order', 'service', 'labor', 'part', 'tire', 'fee', 'subcontract',
  'payment', 'appointment', 'inspection', 'inspection_item', 'inspection_template',
  'canned_service', 'canned_labor', 'canned_part', 'canned_tire', 'canned_fee', 'canned_subcontract',
  'inventory_part', 'inventory_tire', 'user', 'timesheet', 'label', 'label_link', 'location',
  'workflow_status', 'webhook', 'counter', 'audit',
] as const;
export type Kind = typeof KINDS[number];

export class Store {
  readonly db: DatabaseSync;
  private cache = new Map<Kind, Map<string, Row>>();

  constructor(file = ':memory:') {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, data TEXT NOT NULL,
        PRIMARY KEY (kind, id));
      CREATE INDEX IF NOT EXISTS records_parent ON records(kind, parent);`);
  }

  /** All records of a kind, kept in memory (a shop's records fit easily). */
  private all(kind: Kind): Map<string, Row> {
    let m = this.cache.get(kind);
    if (!m) {
      m = new Map();
      const rows = this.db.prepare('SELECT id, data FROM records WHERE kind = ?').all(kind) as { id: string; data: string }[];
      for (const r of rows) m.set(r.id, JSON.parse(r.data) as Row);
      this.cache.set(kind, m);
    }
    return m;
  }

  get(kind: Kind, id: string): Row | undefined {
    const r = this.all(kind).get(id);
    return r ? structuredClone(r) : undefined;
  }

  list(kind: Kind, test?: (r: Row) => boolean): Row[] {
    const out: Row[] = [];
    for (const r of this.all(kind).values()) if (!test || test(r)) out.push(structuredClone(r));
    return out;
  }

  /** Children of a parent record, in their `ordinal` order (then by creation). */
  children(kind: Kind, parentKey: string, parentId: string): Row[] {
    return this.list(kind, (r) => r[parentKey] === parentId)
      .sort((a, b) => Number(a.ordinal ?? 0) - Number(b.ordinal ?? 0) || String(a.createdDate).localeCompare(String(b.createdDate)));
  }

  insert(kind: Kind, data: Row, parent?: string): Row {
    const now = new Date().toISOString();
    const row: Row = { ...data, id: String(data.id ?? randomUUID()), createdDate: data.createdDate ?? now, updatedDate: now };
    this.write(kind, row, parent);
    return structuredClone(row);
  }

  /** Merge a change into a record. Returns the new record, or undefined when it does not exist. */
  update(kind: Kind, id: string, change: Row): Row | undefined {
    const old = this.all(kind).get(id);
    if (!old) return undefined;
    const row: Row = { ...old, ...change, id, createdDate: old.createdDate, updatedDate: new Date().toISOString() };
    this.write(kind, row);
    return structuredClone(row);
  }

  remove(kind: Kind, id: string): boolean {
    const m = this.all(kind);
    if (!m.has(id)) return false;
    this.db.prepare('DELETE FROM records WHERE kind = ? AND id = ?').run(kind, id);
    m.delete(id);
    return true;
  }

  private write(kind: Kind, row: Row, parent?: string): void {
    const id = String(row.id);
    this.db.prepare('INSERT INTO records (kind, id, parent, data) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, parent = COALESCE(excluded.parent, records.parent)')
      .run(kind, id, parent ?? null, JSON.stringify(row));
    this.all(kind).set(id, structuredClone(row));
  }

  /** Next number in a sequence (order numbers, etc.). */
  next(name: string, start: number): number {
    const c = this.get('counter', name);
    const n = c ? Number(c.value) + 1 : start;
    if (c) this.update('counter', name, { value: n }); else this.insert('counter', { id: name, value: n });
    return n;
  }

  /** Run several writes as one: all of them happen or none do. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try { const out = fn(); this.db.exec('COMMIT'); return out; }
    catch (e) { this.db.exec('ROLLBACK'); this.cache.clear(); throw e; }
  }

  close(): void { this.db.close(); }
}

/* ---------- Filters: the `where` objects the Shopmonkey API takes ---------- */

const get = (r: Row, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Row)[k] : undefined), r);

function cmp(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a ?? '').localeCompare(String(b ?? ''));
}

function matchOne(v: unknown, cond: unknown): boolean {
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    return Object.entries(cond as Row).every(([op, x]) => {
      switch (op) {
        case '$eq': case 'equals': return matchOne(v, x);
        case '$ne': case 'not': return !matchOne(v, x);
        case '$in': case 'in': return Array.isArray(x) && x.some((y) => matchOne(v, y));
        case '$nin': case 'notIn': return Array.isArray(x) && !x.some((y) => matchOne(v, y));
        case '$gt': case 'gt': return v != null && cmp(v, x) > 0;
        case '$gte': case 'gte': return v != null && cmp(v, x) >= 0;
        case '$lt': case 'lt': return v != null && cmp(v, x) < 0;
        case '$lte': case 'lte': return v != null && cmp(v, x) <= 0;
        case 'contains': case '$like': return String(v ?? '').toLowerCase().includes(String(x).toLowerCase());
        case 'startsWith': return String(v ?? '').toLowerCase().startsWith(String(x).toLowerCase());
        case 'mode': return true;
        default: return false;
      }
    });
  }
  if (Array.isArray(v)) return v.some((y) => matchOne(y, cond));
  if (typeof cond === 'string' && typeof v === 'number') return String(v) === cond;
  if (typeof cond === 'number' && typeof v === 'string') return v === String(cond);
  return v === cond || (cond === null && v === undefined);
}

/** True when a record passes a `where` filter: { field: value | {$in,$gte,...}, AND: [...], OR: [...] }. */
export function matches(r: Row, where: unknown): boolean {
  if (!where || typeof where !== 'object') return true;
  return Object.entries(where as Row).every(([k, cond]) => {
    if (k === 'AND' || k === '$and') return (Array.isArray(cond) ? cond : [cond]).every((w) => matches(r, w));
    if (k === 'OR' || k === '$or') return (Array.isArray(cond) ? cond : [cond]).some((w) => matches(r, w));
    if (k === 'NOT' || k === '$not') return !matches(r, cond);
    return matchOne(get(r, k), cond);
  });
}

/** Sort by `orderBy` ({field: 'asc'|'desc'} or 'field' / '-field'). Default newest first. */
export function sortRows(rows: Row[], orderBy: unknown): Row[] {
  let key = 'createdDate', dir = -1;
  if (typeof orderBy === 'string' && orderBy) { dir = orderBy.startsWith('-') ? -1 : 1; key = orderBy.replace(/^-/, ''); }
  else if (orderBy && typeof orderBy === 'object') {
    const [k, d] = Object.entries(Array.isArray(orderBy) ? (orderBy[0] as Row) ?? {} : (orderBy as Row))[0] ?? [];
    if (k) { key = k; dir = String(d).toLowerCase() === 'asc' ? 1 : -1; }
  }
  return rows.sort((a, b) => dir * cmp(get(a, key), get(b, key)));
}
