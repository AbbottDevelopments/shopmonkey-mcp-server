# Fork evidence

What other public implementations of this server found, and how much each claim
can be trusted. Written 2026-12-29 against shopmonkey.dev as read that day.

**Nothing here has been run by the maintainers.** This file grades other people's
evidence; it does not create any. No Shopmonkey API key was available.

## Evidence grades

| Grade | Meaning |
|---|---|
| **A** | A captured response or error text is quoted in the fork's code or docs |
| **B** | The author states a live observation or measurement (comment, commit, issue) |
| **C** | Code only: the fork sends it, but nothing says it was run |
| **D** | Shopmonkey documentation only |
| **I** | Inherited: the fork still carries the v1.0.0 behaviour. Not evidence for or against |

A claim is **corroborated** when two or more *independent* forks reach it. A fork
that copied our v1.1.x or v1.2.0 text is not independent of us.

## Forks reviewed

| Fork | Read? | Last commit | Value as evidence |
|---|---|---|---|
| ZanPope/shopmonkey-mcp-server | yes | 2026-09-08 | Small, targeted fixes (email body, service create, `workflowStatusId`). Mostly C |
| AndyKimberle/shopmonkey-mcp-server | yes | 2026-08-18 | Runs in production; two fix commits with live-API comments. B |
| Gypsumequity/shopmonkey-mcp-server | yes | 2026-11-19 | Tracks our v1.1.x; adds measured order-enumeration work. B |
| kent-wq/shopmonkey-mcp | yes | 2026-08-09 | Independent implementation; quotes a live 404. A/B |
| joehannesburgg/shopmonkey-mcp-server | yes | 2026-12-29 | Tracks our v1.2.0; large private-product additions. Mixed B/C |
| CJVlady/shopmonkey-mcp-server | **no** | n/a | Repository is no longer publicly readable. Only what [CREDITS.md](../CREDITS.md) already records is available, and it cannot be re-checked |
| audioedgeaz | issue #1 only | n/a | Live report. B |

## Behaviours

"Ours" is what v1.2.0 does today.

| # | Behaviour | Evidence | Agrees with docs? | Status |
|---|---|---|---|---|
| 1 | Email search body is `{ emails: [ "a@b.co" ] }` | Andy: **B**, comment quotes the live rejection of a singular field (`body must have required property 'emails'`). Zan: **C**, fix commit. CJVlady: B (unreadable). Object elements `[{ email }]`: **our own extrapolation**, no external support | Docs: `emails` is an array, element type unstated | Strings are corroborated by three forks. Objects have no support beyond us. Our "strings first, objects as fallback" order is the right one. Still **unverified** (element type never captured) |
| 2 | Phone search body is `{ phoneNumbers: [ { number } ] }` | Andy: **B**, a fix commit changed strings to objects. joehannesburgg: C | Docs: array, element type unstated | Field-verified by one production user. Unchanged |
| 3 | Customer search by `where.normalizedName.contains` | Only CJVlady (**B**, unreadable). kent-wq sends `where.OR[{field:{contains}}]` on `POST /customer/search` (**C**). Zan and Andy still send our old v1.0.0 body (**I**) | Docs type `where` as "any" | **Still unverified.** Two forks use a `contains` form, neither shows it working |
| 4 | `GET /order` ignores `where` status and customer filters | audioedgeaz **B**. kent-wq sends a `where` and keeps an in-process fallback, which suggests uncertainty (**C**). joehannesburgg's wording is copied from us, so it is not independent | Docs: `where` typed "any" | One live report. Our client-side recheck stays |
| 5 | `GET /order` returns unstable, overlapping pages | Andy **B** (production). Gypsumequity **B**: 58 passes over a shop of about 900 invoices converged on 623 distinct records, while records pulled earlier proved more existed. joehannesburgg **B**: neighbouring pages shared 62 of 100 orders and a naive page walk saw 461 invoices | Not documented | **Corroborated by three independent measurements.** Paging to exhaustion cannot be trusted to be complete. Our output should say so |
| 6 | `orderby` gives a stable order on `GET /order` | Gypsumequity built a probe over five encodings that checks monotonicity and falls back to a sweep. **No result is recorded anywhere** | Docs list `orderby` as an order-instructions string | **Open.** Cheapest high-value question for a live operator |
| 7 | `POST /order/search` does not exist | kent-wq **A**: code comment quotes `Route POST:/v3/order/search not found` | Agrees: no such route is documented | Settled. Do not look for an order search route |
| 8 | Order `number` is a string; `generatedCustomerName` and `generatedVehicleName` exist | kent-wq **B** | Agrees. The Order schema lists all three | Documented. A free-text order filter on these fields is possible client-side |
| 9 | `POST /customer` needs `customerType`; address fields are `address1` / `postalCode` | joehannesburgg **C** (commit message says "required") | Agrees: docs mark `customerType` required | **Our code is wrong here.** We send `address` and `zip` and no `customerType` |
| 10 | `POST /vehicle` needs `size` | joehannesburgg **C** | Agrees: docs mark `size` required | **Our code is wrong here.** Also: colour must come from a fixed list, and `PUT /vehicle/:id/owner` links an owner |
| 11 | Technician assignment: per-line `PUT` versus `labor_bulk` | Zan **C** (per-line). CJVlady **B** reported `labor_bulk` "Route not found" (unreadable) | Docs list the per-line route | We use the per-line route with read-back. Unchanged |
| 12 | Timeclock route is `POST /timesheet/search` | joehannesburgg uses it with `inProgress`, `technicianId.in` (**C**). Zan, Andy, Gypsumequity still call `GET /timeclock` (**I**) | Agrees: documented | Route is corroborated. Filters `inProgress` and `technicianId.in` are documented |
| 13 | Timeclock date filter `where.clockIn.gte` | joehannesburgg sends it **and rechecks `clockIn` client-side every time**. CJVlady sent it too | Not documented | Nobody shows it working, and the one fork that sends it does not trust it. Our client-side-only approach is vindicated |
| 14 | Clock on: `POST /timesheet/clock_in`, clock off: `PUT /timesheet/:id/clock_out` | joehannesburgg **C**. Bodies: `technicianId`, `orderId`, `clockInPlatform`, `activity` (`Labor` / `Service` / `Order`), `serviceId`, `laborId`; clock-out `{ clockOutPlatform }`. Their code reads `r.current ?? r`, so the response may be wrapped | Routes agree with docs | Candidate write tools. Unverified |
| 15 | Manual payment charge body | Nobody. Every fork still posts to `POST /payment` (**I**). joehannesburgg's own comment says the documented route lists no body | Docs: body section still empty | **No evidence from anywhere.** `create_payment` stays as is |
| 16 | Writes must not be retried after a timeout | joehannesburgg only (**C**) | n/a, design point | Sound reasoning, no API claim to verify |

## Conflicts between forks

- **Email element shape:** strings (Andy, Zan, CJVlady) against objects (our v1.1.0).
  The objects came from us, so this is not a real disagreement.
- **Date filter on timeclock:** CJVlady and joehannesburgg send it, we do not.
  Neither shows it honoured.
- **Order filters:** kent-wq sends `where` and falls back, audioedgeaz says it is
  ignored. Consistent if the fallback is what actually runs.

## What this does and does not settle

- **Settled:** rows 7, 8, 9 and 10 (documentation), plus our email ordering.
- **Corroborated but still not captured:** row 5 and the string form in row 1.
- **Open questions for a live operator**, in order of value:
  1. Does `orderby` stabilise `GET /order`? (row 6)
  2. Does `where.normalizedName.contains` filter `POST /customer/search`? (row 3)
  3. What element type does `emails` accept? (row 1)
  4. Is `where.clockIn.gte` honoured on `POST /timesheet/search`? (row 13)
  5. What body does `POST /integration/payment/manual/charge` take? (row 15)

## Not carried over

Several forks contain private-installation work (an authentication bridge, a staff
web app, a knowledge base, shop-specific labor rules, a scheduled history index).
None of it fits a general-purpose server, and none of it is described here beyond
that sentence.
