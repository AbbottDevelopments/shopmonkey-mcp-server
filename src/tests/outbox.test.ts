import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../../public/tech.html', import.meta.url), 'utf8');
const code = page.slice(page.indexOf('// Status taps and notes go first'), page.indexOf('async function queue(key, path, body, label, file)'));

type Entry = { key: string; path: string; body: Record<string, unknown>; label: string; at: number; v: number };
/** Run the page's flush() against a fake outbox. `fail(entry)` returns an error to throw, or nothing to succeed. */
async function run(entries: Entry[], fail: (e: Entry) => unknown, online = true, rounds = 1) {
  const box = new Map(entries.map((e) => [e.key, e])), sent: string[] = [], said: string[] = [];
  const send = async (e: Entry) => { const err = fail(e); if (err) throw err; sent.push(e.key); return {}; };
  const deps = {
    outAll: async () => [...box.values()].sort((a, b) => a.at - b.at), outGet: async (k: string) => box.get(k), outDel: async (k: string) => { box.delete(k); },
    api: (path: string, body: Record<string, unknown>) => send([...box.values()].find((x) => x.body === body)!),
    upload: (body: Record<string, unknown>) => send([...box.values()].find((x) => x.body === body)!),
    merged: () => {}, photoSaved: () => {}, count: async () => {}, say: (t: string) => said.push(t), $: () => null,
    me: { name: 'Dylan' }, navigator: { onLine: online },
  };
  const flush = new Function(...Object.keys(deps), 'let sending = null;' + code + '; return flush;')(...Object.values(deps));
  for (let n = 0; n < rounds; n++) await flush();
  return { sent, left: [...box.keys()], said };
}
const e = (key: string, path: string, at: number): Entry => ({ key, path, body: { key }, label: key, at, v: 1 });

describe('tech tool outbox', () => {
  it('sends status taps and notes before photos and videos', async () => {
    const r = await run([e('photo:1', 'photo', 1), e('item:a', 'item', 2), e('item:b', 'item', 3)], () => null);
    assert.deepEqual(r.sent, ['item:a', 'item:b', 'photo:1']);
  });
  it('a change that will not send no longer holds up the others', async () => {
    const stuck = Object.assign(new Error('x'), { offline: true });
    const r = await run([e('media:1', 'media', 1), e('item:a', 'item', 2), e('photo:2', 'photo', 3)], (x) => (x.key === 'media:1' ? stuck : null));
    assert.deepEqual(r.sent, ['item:a', 'photo:2']); assert.deepEqual(r.left, ['media:1'], 'kept to try again');
  });
  it('gives up on a broken video after a few tries and says so', async () => {
    const stuck = Object.assign(new Error('x'), { offline: true });
    const r = await run([e('media:1', 'media', 1)], () => stuck, true, 4);
    assert.deepEqual(r.left, []); assert.match(r.said.at(-1)!, /couldn't be sent from this phone\. Take it again/);
  });
  it('with no signal at all, keeps everything on the phone', async () => {
    const off = Object.assign(new Error('x'), { offline: true });
    const r = await run([e('item:a', 'item', 1), e('item:b', 'item', 2)], () => off, false, 3);
    assert.deepEqual(r.sent, []); assert.deepEqual(r.left, ['item:a', 'item:b']);
  });
});
