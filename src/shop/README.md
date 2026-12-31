# TJ Shop (built on the side, not connected yet)

A simpler shop system that copies how Shopmonkey works, so the estimator and tech tool can move onto it later.

- `db.ts`: record store (SQLite built into Node, one file on the Railway volume).
- `totals.ts`: totals and profit in cents, with the shop rules (labour $180/h, parts cost / 0.55, supplies 5% capped at $59.99, EPA 2.4% of parts, GST 5%, PST 7%, customer settings win).
- `core.ts`: rules for orders (Estimate -> RepairOrder -> Invoice), jobs and lines, locked and paid invoices, payments, inspections, time clock, canned jobs, labels.
- `api.ts`: a Shopmonkey v3 compatible API at `/v3` with the same paths, field names and `{ success, data, meta }` replies.
- `server.ts`: sign-in and the office screens at `/shop` (`public/shop.html`): job board, orders, customers, calendar, canned jobs, settings.
- `main.ts`: runs it on its own: `node dist/shop/main.js`.

Checked by `src/tests/shop.test.ts`, which runs the estimator's own Shopmonkey tools and the tech tool's code against it (estimate #5463 comes out to $1,511.34, the same as in Shopmonkey).

## Connecting it later

1. Set Railway variables: `SHOP_API_KEYS` (24+ characters), `SHOP_SECRET`, `SHOP_OWNER_EMAIL`, `SHOP_OWNER_PASSWORD`.
2. Mount `createShop().handle` in `src/http.ts` (it handles `/shop` and `/v3` and returns false for anything else), or run `main.ts` as its own service.
3. Move the data over from Shopmonkey (customers, vehicles, canned jobs, open orders). An importer still has to be written.
4. Point the estimator and tech tool at it: `SHOPMONKEY_BASE_URL=https://<host>/v3` and `SHOPMONKEY_API_KEY=<one of SHOP_API_KEYS>`.

Not built yet: texting and email to customers, card payments (payments are recorded, not charged), parts ordering, reports beyond what the goal board needs, and the data import.
