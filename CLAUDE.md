# TJ Auto Group: Shopmonkey connector, Estimate desk and Tech tool

TJ Auto Group is an auto repair shop in Richmond, BC (tjautorichmond.ca). The owner is Jo. This repo runs as ONE Railway
service with three parts:

- **Claude connector (MCP)**: about 100 Shopmonkey tools (`src/tools`, `src/server.ts`, `src/registry.ts`).
- **Estimate desk** for service advisors: https://tj-auto-estimator.up.railway.app/app (`public/app.html`, `src/web`).
  Tabs: Chat, Quick price (vehicle + job -> price breakdown, nothing saved; `src/web/quick.ts`), Library, Knowledge,
  From the bay (`/tech/bay`), Daily goal (`/tech/goal`).
- **Tech tool** for technicians' phones: https://tj-auto-estimator.up.railway.app/tech (`public/tech.html`, `src/tech`).
  Installable as a phone app (manifest + pass-through service worker).

It is a proof of concept for TJ only; versions may be sold later.

## Shop rules (apply everywhere)

- Labour $180/h. Parts = cost / 0.55. Oil changes 0.5 h.
- Researched/book labour: minimum 1 h, round up to 0.5 h, then add overhead: 1-2 h +0.4, 2-3 h +0.8, 3-4 h +1.0,
  4-5.5 h +1.5, 5.5-8.5 h +2, over that +3.
- The flat-rate price list in the knowledge base overrides the labour rule (tires, alignments, diagnostics $180/h with
  half credited to the repair, Tesla packages, pre-purchase inspection $200, etc.).
- Estimate totals: shop supplies 5% of labour + parts, EPA 2.4% of parts, GST 5%, PST 7%. Customer overrides win.
- BC tire levy: $7 per new tire as its own line, no markup.
- New customers: never ask for a VIN; province defaults to BC.
- Recommended add-ons go on as separate recommended jobs, visible (not hidden). Same in the tech tool.
- BG products only with an oil change, gas/hybrid, 2010+: under 120,000 km the $146 Engine & Fuel kit (+ lifetime
  protection note); 120,000 km and over the $99.99 Engine Plus kit; never for EVs/diesels. Direct-injection engines get
  the $348 carbon clean unless it, or walnut blasting, was already done.
- **Estimates are made and saved straight away** (no plan confirmation, no approval card), including the customer,
  vehicle or VIN they need (duplicate checks run first) and line fixes on estimates made in the same chat.
  Still needs an approval card: anything on an invoice, removing lines, editing lines on estimates not made in that chat.
- Paid or locked invoices are never changed. Never delete customers, vehicles or whole orders.

## Accuracy rules for guides, specs and 3D

- **Never guess a spec.** Torque, angles, sequences, TTY bolts, fluid types/capacities, pressures, routing and part
  layout need 2+ independent sources (real URLs the search returned, or shop data). `checkSpecs()` in
  `src/tech/guide.ts` enforces it: unconfirmed values are hidden and spec numbers are scrubbed from step text.
- Techs don't see source links (kept on the server).
- 3D walkthroughs are per vehicle and job, never shared between cars. They follow the guide's confirmed layout and use
  the part library variants in `public/tech.html` (`partLib`) and `LIB_VARIANTS` in `src/tech/model3d.ts`.
  Default style is line drawing; style changes need the model key version bumped (`cad4|` in `src/tech/routes.ts`).
- BG Platinum fuel service jobs (BG tool: fuel service, induction, carbon clean) follow BG's own page for the engine from
  https://www.bgprod.com/reference/platref/ (`src/tech/bg.ts`); no matching page means no invented BG steps. BG's site blocks
  our server, so with Jo's OK (Dec 29) the guide maker opens BG's pages via Anthropic's web fetch (bgprod.com only).
  Techs get a button to BG's page (the one exception to hiding sources).
- Wiring viewer shows a labelled DEMO until a licensed source is connected (`src/tech/wiring.ts` provider slot).
- Don't integrate unlicensed manual sources (Operation CHARM / charm.li, lemon-manuals). ALLDATA's API is too
  expensive; the shop has a normal ALLDATA subscription (no scraping or logging in for them).

## Inspection photos and videos (`src/tech/media.ts`)

Shopmonkey won't take uploads from us, so tech photos and videos go to the Railway bucket `tj-inspection-media`
(MEDIA_* variables reference it). Each inspection item gets one unguessable public link (`/tech/m/<token>`, no customer
details) written at the end of its Shopmonkey note as "See pictures of <item>: <link>" (MEDIA_LINK_STYLE=markdown|html for a
real link); the tech tool hides that line from the tech and puts it back on every save. The page shows that item first,
then the rest of the job's photos grouped by item. Files are never deleted except when a tech deletes one.

## Daily goal board (`src/tech/goal.ts`, `public/goal.html`)

Shop goal = techs working x $1,000 (minimum $800) at $180/h. The top number is labour on orders invoiced that day (Shopmonkey's labour sale after labour discounts, everyone sees it);
the techs' own lines still count labour on the day its tech marks the line complete.
Profit (admins only) uses Shopmonkey's own `profitability` on orders invoiced that day, minus tech pay (wage x paid
hours) and overhead (monthly / working days). Default profit goal $10,000/day. Techs only see their own line.

## TJ Shop (side build, not connected)

`src/shop` + `public/shop.html`: a simpler Shopmonkey copy with a Shopmonkey v3 compatible API (`/v3`) and office
screens (`/shop`). Not mounted in the Railway service yet. See `src/shop/README.md` for how it connects later.

## Working on the code

- TypeScript, Node, no framework. Pages are single HTML files with inline script (check with `node --check`).
- Tests: `npm test` (node:test). Keep them passing; add a test with each change.
- Shopmonkey API v3 rate-limits hard: keep batches small (3 at a time), cache, and never retry writes.
- Data lives on the Railway volume in `DATA_DIR` (guides, models, spec bank, conversations, accounts, goal settings).
- Secrets are Railway variables (Shopmonkey key, Anthropic key, APP_USERS, session secret, starter password).
  Never print, commit or ask the user to paste them. Estimator admins are `name:password:admin` in APP_USERS.

## Deploying

1. Branch from `master`, commit, open a PR on joehannesburgg/shopmonkey-mcp-server and merge it.
2. Check https://tj-auto-estimator.up.railway.app/api/busy shows `"activeChats":0` before restarting.
3. Redeploy the merge commit on Railway (project 5efbeca4-981e-460b-8460-f10335012474, service
   60fcaef9-2ae5-4bca-8d60-97fb383cb858, environment 5646e7b0-2217-4d18-b40a-04189976257d) and confirm SUCCESS.
Keep the old Railway domain: the sign-in gate depends on it.
