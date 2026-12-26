// What the tech tool keeps itself, in DATA_DIR/tech: findings on their way to the estimate, and photos.
// (Shopmonkey only accepts photo uploads from approved websites, so photos stay here for now.)
import { promises as fs } from 'node:fs';
import path from 'node:path';

export type FindingState = 'waiting' | 'pricing' | 'added' | 'already' | 'blocked' | 'failed';
export interface Job { serviceId: string; name: string; dollars?: number; hidden?: boolean; partial?: boolean; basis?: string }
export interface Finding {
  key: string; orderId: string; number: string; vehicle: string; inspectionId: string; itemId: string; item: string;
  status: 'Yellow' | 'Red'; note: string; tech: string; at: number; runAt: number; state: FindingState;
  detail?: string; done?: boolean;
  jobs?: Job[];        // what has been added to the estimate for this item, over time
  reverted?: boolean;  // a tech marked it OK after its job was added
}
export interface Photo { id: string; orderId: string; itemId: string; by: string; at: number; size: number }
interface State { findings: Record<string, Finding>; photos: Record<string, Photo>; preset: Record<string, true> }

const dir = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'tech');
const file = () => path.join(dir(), 'state.json');
const photoFile = (id: string) => path.join(dir(), 'photos', `${id}.jpg`);
export const PHOTO_BUDGET = 250 * 1024 * 1024; // the volume is 500 MB and the estimator needs its share

let cache: State | undefined;
let loading: Promise<State> | undefined;
let writing: Promise<void> = Promise.resolve();

export function load(): Promise<State> {
  if (cache) return Promise.resolve(cache);
  loading ??= (async () => {
    let s: State = { findings: {}, photos: {}, preset: {} };
    try { s = { ...s, ...(JSON.parse(await fs.readFile(file(), 'utf8')) as State) }; }
    catch (e) { if ((e as { code?: string }).code !== 'ENOENT') { await fs.rename(file(), `${file()}.bad-${Date.now()}`).catch(() => {}); } }
    // Findings saved by the first version held one job directly.
    for (const f of Object.values(s.findings) as Array<Finding & { serviceId?: string; job?: string; dollars?: number; hidden?: boolean }>) {
      if (f.serviceId && !f.jobs) f.jobs = [{ serviceId: f.serviceId, name: f.job ?? f.item, dollars: f.dollars, hidden: f.hidden, ...(f.state === 'failed' ? { partial: true } : {}) }];
      delete f.serviceId; delete f.job; delete f.dollars; delete f.hidden;
    }
    cache = s; return s;
  })().finally(() => { loading = undefined; });
  return loading;
}
export function save(): Promise<void> {
  const text = JSON.stringify(cache);
  const next = writing.catch(() => {}).then(async () => {
    await fs.mkdir(dir(), { recursive: true });
    const tmp = `${file()}.tmp`;
    await fs.writeFile(tmp, text); await fs.rename(tmp, file());
  });
  writing = next;
  return next;
}

export async function addPhoto(p: Omit<Photo, 'at' | 'size'>, bytes: Buffer): Promise<Photo> {
  const s = await load();
  if (s.photos[p.id]) return s.photos[p.id]; // the phone sent it twice
  const used = Object.values(s.photos).reduce((n, x) => n + x.size, 0);
  if (used + bytes.length > PHOTO_BUDGET) throw Object.assign(new Error('Photo storage is full. Tell the office.'), { status: 507 });
  await fs.mkdir(path.dirname(photoFile(p.id)), { recursive: true });
  await fs.writeFile(photoFile(p.id), bytes);
  s.photos[p.id] = { ...p, at: Date.now(), size: bytes.length };
  await save();
  return s.photos[p.id];
}
export const readPhoto = (id: string): Promise<Buffer> => fs.readFile(photoFile(id));
export async function removePhoto(id: string): Promise<void> {
  const s = await load(); delete s.photos[id]; await save(); await fs.unlink(photoFile(id)).catch(() => {});
}
export async function photosFor(orderId: string): Promise<Photo[]> {
  return Object.values((await load()).photos).filter((p) => p.orderId === orderId).sort((a, b) => a.at - b.at);
}
export function _reset(): void { cache = undefined; loading = undefined; }
