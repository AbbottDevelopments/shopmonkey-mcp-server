#!/usr/bin/env node
// TJ Shop on its own: `node dist/shop/main.js`. Not started by the Railway service yet.
// Settings (Railway variables later): SHOP_PORT, SHOP_DB, SHOP_API_KEYS (comma separated, 24+ chars),
// SHOP_SECRET, SHOP_OWNER_EMAIL, SHOP_OWNER_PASSWORD.

import { createShop } from './server.js';

const { server } = createShop({
  dbFile: process.env.SHOP_DB,
  apiKeys: (process.env.SHOP_API_KEYS ?? '').split(',').map((k) => k.trim()).filter(Boolean),
  secret: process.env.SHOP_SECRET,
  owner: process.env.SHOP_OWNER_EMAIL && process.env.SHOP_OWNER_PASSWORD ? { email: process.env.SHOP_OWNER_EMAIL, password: process.env.SHOP_OWNER_PASSWORD } : undefined,
});
const port = Number(process.env.SHOP_PORT ?? 3100);
server().listen(port, () => console.log(`TJ Shop on http://localhost:${port}/shop (API at /v3)`));
