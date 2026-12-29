// Finding an order by its RO number uses Shopmonkey's `where` filter (its plain paging skips orders).
import { it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { findOrderByNumber } from '../tools/estimates.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

it('finds an RO by number with one filtered request', async () => {
  process.env.SHOPMONKEY_API_KEY = 'k';
  const urls: string[] = [];
  globalThis.fetch = (async (u: string | URL) => {
    const url = new URL(String(u)); urls.push(url.pathname + url.search);
    const w = url.searchParams.get('where');
    if (url.pathname.endsWith('/order') && w && JSON.parse(w).number === '5495') return new Response(JSON.stringify({ success: true, data: [{ id: 'yaris', number: '5495' }] }));
    return new Response(JSON.stringify({ success: true, data: [] }));
  }) as typeof fetch;
  const o = await findOrderByNumber('5495');
  assert.equal(o?.id, 'yaris');
  assert.equal(urls.length, 1, 'no paging through the whole list');
});
