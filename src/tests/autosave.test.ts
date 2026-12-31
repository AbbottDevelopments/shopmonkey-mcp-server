import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../../public/tech.html', import.meta.url), 'utf8');
const start = page.indexOf('/* ---- auto-save:'), end = page.indexOf('/* ---- outbox:');
const code = page.slice(start, end);

/** Run the page's auto-save block with a fake phone storage and timers. */
function load(stored: Record<string, string> = {}) {
  const store = { ...stored }, writes: string[] = [], timers: Array<() => void> = [], events: Record<string, () => void> = {};
  const localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; writes.push(k); } };
  const doc = { visibilityState: 'visible' };
  const api = new Function('localStorage', 'setInterval', 'addEventListener', 'document',
    code + '; return { draftGet, draftSet, draftFlush, noteWaits, flushAll };')(localStorage, (f: () => void) => timers.push(f), (n: string, f: () => void) => { events[n] = f; }, doc);
  return { ...api, store, writes, tick: () => timers.forEach((f) => f()), hide: () => { doc.visibilityState = 'hidden'; events.visibilitychange(); } };
}

describe('tech tool auto-save', () => {
  it('keeps typed text on the phone every few seconds, only when something changed', () => {
    const a = load();
    a.draftSet('talk:1', 'front pads 3 mm');
    assert.equal(a.writes.length, 0, 'nothing written until the timer');
    a.tick(); assert.equal(a.writes.length, 1);
    a.tick(); assert.equal(a.writes.length, 1, 'no change, no write');
    assert.equal(JSON.parse(a.store['tj-drafts'])['talk:1'].v, 'front pads 3 mm');
    const b = load(a.store); assert.equal(b.draftGet('talk:1'), 'front pads 3 mm', 'survives closing the app');
  });
  it('saves at once when the app is hidden, including notes waiting for the typing pause', () => {
    const a = load(); let sent = 0;
    a.draftSet('miles:9', { n: '140000', unit: 'km' }); a.noteWaits.set('x', () => { sent++; });
    a.hide();
    assert.equal(sent, 1); assert.equal(a.noteWaits.size, 0); assert.ok(a.store['tj-drafts'].includes('140000'));
  });
  it('stays small: caps text, keeps 150 drafts at most, drops anything over 3 days old, and clears saved work', () => {
    const old = JSON.stringify({ 'talk:old': { v: 'x', at: Date.now() - 4 * 864e5 }, 'talk:new': { v: 'y', at: Date.now() } });
    const a = load({ 'tj-drafts': old });
    assert.equal(a.draftGet('talk:old'), undefined); assert.equal(a.draftGet('talk:new'), 'y');
    a.draftSet('talk:big', 'z'.repeat(50000)); assert.equal(a.draftGet('talk:big').length, 20000);
    for (let n = 0; n < 200; n++) a.draftSet('k' + n, 'v');
    a.tick(); assert.ok(Object.keys(JSON.parse(a.store['tj-drafts'])).length <= 150);
    a.draftSet('talk:new', ''); assert.equal(a.draftGet('talk:new'), undefined);
  });
  it('is wired to the talk-through box, the results check, mileage and the add pop-up', () => {
    for (const k of ['"talk:" + iid', '"heard:" + iid', '"miles:" + j.id', '"add:" + state.insp', 'Pick up where you left off']) assert.ok(page.includes(k), k);
    assert.ok(!page.includes('state.draft'), 'the old shared draft (one for every car) is gone');
  });
});
