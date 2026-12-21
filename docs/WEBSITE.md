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
