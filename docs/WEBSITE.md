# Estimate desk website (TJ Auto Group proof of concept)

The server also hosts a website for service advisors at `/app` (the root `/` redirects
there in a browser). It uses the same tools, past-invoice index, estimate library and
knowledge base as the Claude connector, and runs Claude on the shop's own Anthropic API key.

## Railway variables (service: shopmonkey-mcp-server)

| Variable | Example | What it does |
|---|---|---|
| `ANTHROPIC_API_KEY` | `sk-ant-...` | Claude for the estimate chat and for reading photos/scans. Create at console.anthropic.com. |
| `APP_USERS` | `sam:Long-Pass-1,tj:Other-Long-Pass:admin` | Advisor accounts, comma-separated `username:password[:admin]`. Admins manage the knowledge base. |
| `SESSION_SECRET` | 40+ random characters | Signs sign-in cookies. Without it everyone is signed out on each redeploy. |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-6` (default) | Optional model override. |

## Security notes
- Every `/api` route except sign-in needs a session cookie (HttpOnly, SameSite=Strict, 12 h).
- 8 failed sign-ins from one IP lock that IP out for 15 minutes.
- The knowledge base routes are admin-only on the server.
- Anything that changes Shopmonkey (new customer, estimate, line edits) waits for the advisor's Approve click.
- The Claude connector endpoint at `/` keeps its own bearer-token auth; the website does not use it.

## Technician tool (`/tech`) and the advisor's list (`/tech/bay`)

A phone page for technicians: today's jobs, a job by RO number, and inspections by tapping or talking.
Code is in `src/tech/`, pages are `public/tech.html` and `public/bay.html`.

| Variable | Example | What it does |
|---|---|---|
| `TECH_HIDE_NEW_JOBS` | `off` | By default new recommended jobs are added hidden, and an advisor shows them to the customer from `/tech/bay`. `off` adds them visible. |
| `TECH_STARTER_IDS`, `TECH_STARTER_PASSWORD`, `TECH_STARTER_UNTIL` | ids, password, date | Named Shopmonkey users can sign in once with this password until the date, only to choose their own. |
| `TECH_OFFICE_ID` | Shopmonkey user id | Who estimator logins count as when they clock on from the tech tool. |
| `TECH_PRICE_DELAY_MS` | `60000` (default) | How long after the last change findings are priced. |

- Logins: an admin opens `/tech/bay`, picks a technician from Shopmonkey's user list and sends them a one-time link. They sign in with their Shopmonkey email and a password for this tool. Kept (hashed) in `DATA_DIR/tech/accounts.json`. Shopmonkey's API can't sign its users in to other sites, so Shopmonkey passwords are never asked for.
- Today shows the calendar (`POST /appointment/search`) and nothing else.
- Clock on/off uses Shopmonkey's time clock per labour line, and assigns the technician to unassigned lines.
- Claude calls never force a tool (`tool_choice`): Sonnet 5.5 and newer answer 400.
- Technician sign-ins only work under `/tech`; the estimator's `/api` routes refuse them. Estimator accounts can open both.
- Phones never receive a customer's last name, phone number or email.
- An inspection is marked complete when every item has a status. Yellow and Red items are priced about a minute after the last change, finished or not (and again when more is added) with the estimator's own PRICING rules (`RULES` in `src/web/agent.ts`) and added as recommended jobs. Keep the `PRICING` and `WORKFLOW FOR AN ESTIMATE` headings there: `pricingRules()` reads between them.
- Paid and locked invoices are never changed.
- Photos are stored in `DATA_DIR/tech/photos` (250 MB limit), because Shopmonkey's `POST /blob` only accepts approved website addresses.
- `/api/busy` also counts findings being priced.
