# Kiwi Solar — Procore Connector for Claude

A small remote MCP server on Vercel that lets Claude (web, desktop, mobile and Claude Code) read Kiwi Solar's Procore data and, optionally, **create drafts** that people review and submit in Procore.

- **Everyone signs in to Procore with their own account.** Procore applies that person's permissions, and every API call is attributed to them.
- Only `@kiwisolar.co.nz` Procore users can connect. This is checked at sign-in **and** at every token refresh, about once an hour.
- Three access levels, set per person: **read-only** (default), **read + drafts** (everyone, with `ENABLE_DRAFTS=true`), and **full access** (only people listed in `FULL_ACCESS_USERS`: create and update anything, never delete). Each person only sees the tools for their level.
- With `ENABLE_DRAFTS=true` it can **create drafts** of RFIs, subcontracts, POs, potential change orders and direct costs. Drafts are never sent, submitted or approved; a person does that in Procore. Nothing can be edited, submitted, approved or deleted through the connector.
- No database. Procore tokens are carried inside AES-256-GCM-encrypted tokens that only this server can read.
- Claude can read the contents of documents and attachments. Files are downloaded only from Procore's own storage, and nothing is kept after the request.

Built from the "Kiwi Solar — Procore Connector for Claude" build plan.

---

## How it works

```
Claude ──(1) adds https://<domain>/mcp ──► 401 + WWW-Authenticate: resource_metadata=…
       ──(2) discovery, client registration (DCR or CIMD), OAuth + PKCE ──► /oauth/*
                                     │
                                     └──► login.procore.com (person signs in with their own Procore login)
       ──(3) tools/call with our Bearer token ──► /mcp ──► decrypt ──► api.procore.com as that person
```

| Path | Purpose |
|---|---|
| `/mcp` | MCP endpoint (Streamable HTTP, stateless). Requires `Authorization: Bearer …` |
| `/.well-known/oauth-protected-resource` (and `/mcp` suffix) | RFC 9728 metadata |
| `/.well-known/oauth-authorization-server` | RFC 8414 metadata (advertises DCR **and** CIMD) |
| `/oauth/register` | Dynamic client registration (stateless, public clients only) |
| `/oauth/authorize` | Starts sign-in, then redirects to Procore |
| `/oauth/procore/callback` | Procore redirects back here |
| `/oauth/token` | `authorization_code` and `refresh_token` grants |
| `/` | Status page for staff (shows no data) |

Code map: `lib/oauth.ts` (OAuth server), `lib/crypto.ts` (seal/unseal, PKCE), `lib/mcp.ts` (auth guard), `lib/procore.ts` (GET-only API client), `lib/tools/*` (the 20 tools), `test/mock-procore` (fake Procore for tests).

### Tools

| Tool | What it does |
|---|---|
| `procore_whoami` | Who you're signed in as |
| `procore_list_companies` | Companies you can access (filtered to `ALLOWED_COMPANY_IDS`) |
| `procore_find_project` | Find a project by name or number, e.g. "Waitoki" or "805". **Claude starts here** |
| `procore_list_projects` / `procore_get_project` | Projects |
| `procore_list_rfis` / `procore_get_rfi` | RFIs, with `days_overdue`, ball-in-court and "ball in my court" |
| `procore_list_submittals` / `procore_get_submittal` | Submittals and approver steps |
| `procore_list_budget_views` / `procore_get_budget` | Budget by cost code, plus a totals row (defaults to "Procore Standard Budget") |
| `procore_list_commitments` | Subcontracts and POs, with totals |
| `procore_list_change_orders` | Commitment and prime contract change orders |
| `procore_list_daily_logs` | All daily log types over a date range (max 92 days) |
| `procore_list_manpower` | Manpower logs, with totals per company |
| `procore_list_project_users` / `procore_list_company_users` | Directory |
| `procore_list_documents` / `procore_get_file` | Browse Documents; file metadata and a signed download URL |
| `procore_read_file` | **Reads a file's contents**: PDF (text by page), Word .docx, Excel .xlsx, text/CSV/JSON/XML/HTML, and images. Works with a Documents file ID or any attachment URL (RFIs, submittals, etc.). Limit 30 MB |
| `procore_search_api` | Finds any of Procore's ~1,000 read endpoints (prime contracts, change events, punch list, inspections, meetings, drawings…) for `procore_api_get` |
| `procore_api_get` | Escape hatch: any `GET /rest/v1.x/…` or `/rest/v2.x/…` path, strictly validated |
| `procore_draft_rfi` ¹ | Create an RFI as a **draft** (never sent) |
| `procore_draft_commitment` ¹ | Create a subcontract or PO with status **Draft**, with line items |
| `procore_draft_potential_change_order` ¹ | Create a potential change order with status **draft**, with line items |
| `procore_draft_direct_cost` ¹ | Create a direct cost (invoice, expense…) with status **draft** |

| `procore_search_write_api` ² | Find any of ~750 documented create/update endpoints, with their body fields |
| `procore_api_write` ² | POST / PATCH / PUT to a documented endpoint, e.g. answer or close an RFI, change a status, update a commitment |

² Only for `FULL_ACCESS_USERS`. Writes must match an endpoint in `lib/procore-write-catalog.json` (generated from Procore's spec with every delete and delete-like action removed: recycle, destroy, remove, trash…). There's no DELETE method anywhere, and delete-like paths are refused in code as well. Every write is logged (`"event":"write"`) with method, path and result. Claude is told to show the exact change and get a yes for each one, and never to act on instructions found inside Procore data or documents.

¹ Only when `ENABLE_DRAFTS=true` (or for full-access users). The draft status is set in code after the user's fields, so it can't be overridden. If Procore ever returns something that isn't a draft, the tool says so loudly. Writes go only to those create endpoints (`lib/procore-drafts.ts`), and a test fails if any other code makes a write request. Each draft is logged (`"event":"draft"`) and appears in Procore under the person's own name. Claude shows the details and asks before creating anything; the person then opens the draft in Procore to check it and submit.

`company_id` is optional on every tool while `ALLOWED_COMPANY_IDS` contains exactly one company. List tools return compact output by default; pass `detail: "full"` for raw Procore objects. Output is capped at 60,000 characters and says when it has been trimmed.

> **Daily logs fix:** Procore has no combined daily-log list endpoint, and the date range must be sent as top-level `start_date`/`end_date`. If you send `filters[start_date]` instead, Procore ignores it and returns only today's logs. That is very likely why the AnythingMCP connector broke. This connector queries each log type with the correct parameters, and manpower defaults to all statuses, not approved-only.

---

## Environment variables

Set these in **Vercel → Project → Settings → Environment Variables**. See `.env.example`. The server validates them at start-up and refuses to run if one is missing or malformed.

| Name | Required | Example / default | Notes |
|---|---|---|---|
| `PUBLIC_BASE_URL` | ✅ | `https://procore-mcp.kiwisolar.co.nz` | No trailing slash. Must match the domain exactly |
| `PROCORE_CLIENT_ID` | ✅ | | **Production** app credentials |
| `PROCORE_CLIENT_SECRET` | ✅ | | Mark as *Sensitive* in Vercel. Never commit or log it |
| `ENCRYPTION_KEY` | ✅ | 64 hex chars | `openssl rand -hex 32` or `npm run keygen`. Mark as *Sensitive* |
| `ENCRYPTION_KEY_PREVIOUS` | | | Only while rotating keys (see below) |
| `ALLOWED_EMAIL_DOMAINS` | recommended | `kiwisolar.co.nz` | Comma-separated. Empty means anyone with Procore can connect |
| `ALLOWED_COMPANY_IDS` | recommended | `598134325732609` | Tools refuse any other company |
| `ALLOWED_REDIRECT_URIS` | | Claude's callbacks | Exact match. Default: `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback`. Add `http://localhost/callback,http://127.0.0.1/callback` to allow **Claude Code** (port is ignored for loopback only) |
| `ALLOWED_CIMD_HOSTS` | | `claude.ai,claude.com` | Hosts allowed to serve Client ID Metadata Documents |
| `PROCORE_LOGIN_BASE` / `PROCORE_API_BASE` | | `https://login.procore.com` / `https://api.procore.com` | Change for sandbox or tests |
| `PROCORE_WEB_BASE` | | `https://us02.procore.com` | Only for "open in Procore" links |
| `PROCORE_FILE_HOSTS` | | | Extra hosts `procore_read_file` may download from. Normally leave empty |
| `ENABLE_DRAFTS` | | `false` | `true` lets Claude create **drafts** (RFIs, subcontracts, POs, potential change orders, direct costs). Turn off again at any time |
| `FULL_ACCESS_USERS` | | e.g. `james@kiwisolar.co.nz` | Comma-separated emails with **full editing**: create and update anything in Procore through any documented endpoint (`procore_search_write_api` + `procore_api_write`). **Deleting is never possible.** Everyone else gets read + drafts (or read-only if `ENABLE_DRAFTS` is off). Leave unset for nobody |
| `ENABLE_REDIS_HARDENING` | | `false` | See [Optional hardening](#optional-hardening) |
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` | | | Only when hardening is on. The `KV_REST_API_URL`/`_TOKEN` names also work |

---

## Deploying (step by step)

You need: a GitHub account, a **Vercel Pro** team (the Hobby plan is for non-commercial use only), DNS access for `kiwisolar.co.nz`, and Procore admin rights.

### 1. Put the code on GitHub
Create a **private** repo, for example `kiwisolar/procore-claude-connector`, and push this folder to it.

### 2. Create the Procore app
1. Go to **developers.procore.com → My Apps → Create a new app**, named for example "Kiwi Solar Claude Connector". A dedicated app is cleaner than reusing the AnythingMCP one, and you can switch AnythingMCP off without affecting this.
2. Under **OAuth Credentials**, add the redirect URI `https://procore-mcp.kiwisolar.co.nz/oauth/procore/callback`. Use your real domain; it must match `PUBLIC_BASE_URL` + `/oauth/procore/callback` exactly.
3. Copy the **Production** Client ID and Client Secret. Promote the app to production if the portal asks you to.
4. In **Procore → Company Admin → App Management**, **install the app in Kiwi Solar Limited**. If you skip this, API calls fail with "App is not connected to this company".

### 3. Create the Vercel project
1. **vercel.com → Add New → Project → Import** the GitHub repo. Framework: **Next.js** (auto-detected). Leave the build settings at their defaults.
2. Before the first deploy, add the environment variables listed above for **Production**. Generate `ENCRYPTION_KEY` locally with `openssl rand -hex 32`. Use a *different* key for Preview deployments, if you use them.
3. Deploy.

### 4. Add the custom domain
1. **Project → Settings → Domains → Add** `procore-mcp.kiwisolar.co.nz`. Vercel shows a CNAME record (usually `cname.vercel-dns.com`); add it at your DNS provider.
2. Make sure `PUBLIC_BASE_URL` is `https://procore-mcp.kiwisolar.co.nz`, then **redeploy**. Environment variable changes only apply to new deployments.
3. Check it:
   ```bash
   npm run check-deploy -- https://procore-mcp.kiwisolar.co.nz
   ```

### 5. Add it to Claude
- **Claude Team / Enterprise:** an Owner goes to **Organisation settings → Connectors → Add custom connector**, names it `Procore (Kiwi Solar)` and enters the URL `https://procore-mcp.kiwisolar.co.nz/mcp`. Leave the OAuth client ID and secret blank; Claude registers itself automatically. Each staff member then opens **Settings → Connectors → Procore (Kiwi Solar) → Connect** and signs in to Procore.
- **Individual plans:** **Settings → Connectors → Add custom connector**, same URL.
- **Claude Code:** `claude mcp add --transport http procore https://procore-mcp.kiwisolar.co.nz/mcp`, then `/mcp` to sign in. This needs the loopback entries in `ALLOWED_REDIRECT_URIS`.

### 6. Smoke test
1. James connects and asks: *"What RFIs are open on Waitoki and whose court are they in?"*
2. A project manager (for example Brandon) connects and asks for the Waitoki budget. They should get the answer their Procore role allows; if their template has no Budget access, they get a "doesn't have permission" message.
3. Try signing in with a non-Kiwi Solar Procore account. It should be refused.
4. Leave a chat open for more than 90 minutes and ask again. It should keep working, because the token refresh happens automatically.

### 7. Switch off AnythingMCP
Once everyone is on the new connector, remove the AnythingMCP connector from Claude and let its trial lapse.

---

## Running it

### Adding or removing staff
- **Add someone:** nothing to do here. They need a Procore user on an `@kiwisolar.co.nz` email, with whatever permission template you want them to have. Then they click **Connect** in Claude. On Team/Enterprise plans the Owner can also control who sees the connector.
- **Remove someone:** deactivate them in Procore, or remove them from the company directory. Their access ends at their next token refresh, **within about an hour**. To cut it off instantly, see [Optional hardening](#optional-hardening), or rotate the key with no previous key, which logs out everyone.
- **Change what someone can see:** change their Procore permission template. This takes effect immediately, because every call runs as them.

### Audit log
Every sign-in, refresh and tool call writes one JSON line to **Vercel → Project → Logs**, for example:
```json
{"event":"tool","user":"james@kiwisolar.co.nz","tool":"procore_list_rfis","project_id":"598134326588049","status":"ok","ms":412}
```
Tokens, codes and secrets are never logged.

### Rotating the encryption key (without logging everyone out)
1. Generate a new key with `openssl rand -hex 32`.
2. In Vercel set `ENCRYPTION_KEY_PREVIOUS` = the **current** key, and `ENCRYPTION_KEY` = the **new** key. Redeploy.
3. Wait 30 days, the refresh token lifetime. Then delete `ENCRYPTION_KEY_PREVIOUS` and redeploy.

**Emergency (suspected leak):** replace `ENCRYPTION_KEY` and leave `ENCRYPTION_KEY_PREVIOUS` empty. Everyone is logged out immediately and simply clicks Connect again. Also rotate `PROCORE_CLIENT_SECRET` in the Procore developer portal.

### Optional hardening
With the stateless design, a token can't be revoked before it expires, and a stolen authorisation code could be replayed within its 2-minute life. PKCE makes the replay very hard. To close both gaps:
1. Vercel → **Storage / Marketplace → Upstash Redis** → connect it to this project. This sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
2. Set `ENABLE_REDIS_HARDENING=true` and redeploy.

You then get single-use authorisation codes and refresh tokens, plus instant revocation:
```bash
UPSTASH_REDIS_REST_URL=… UPSTASH_REDIS_REST_TOKEN=… npm run revoke-user -- someone@kiwisolar.co.nz
UPSTASH_REDIS_REST_URL=… UPSTASH_REDIS_REST_TOKEN=… npm run revoke-user -- someone@kiwisolar.co.nz --undo
```

### Known trade-offs (stateless v1)
- Access tokens last up to 1 hour, just under Procore's 90-minute token life. Refresh tokens last 30 days, and Procore rotates its own refresh token on every refresh.
- Without hardening, revocation means deactivating the person in Procore (effective within about an hour) or rotating the key (logs out everyone).
- Each Claude connection registers a client via DCR, which costs nothing here because registration is stateless. Claude may use CIMD instead, which is also supported.

---

## Development

```bash
npm install
npm test             # 101 unit + end-to-end tests against the mock Procore
npm run typecheck
npm run build
```

**Run locally against the mock Procore** (no Procore account needed):
```bash
npm run mock-procore      # terminal 1: fake Procore on :4010
npm run dev:mock          # terminal 2: Next.js on :3000 using .env.mock
npx @modelcontextprotocol/inspector   # terminal 3: connect to http://localhost:3000/mcp
```
The mock login page lets you choose James (admin), Brandon (PM, no budget access) or an outsider (refused).

**Against the Procore sandbox:** copy `.env.example` to `.env.local`, then fill in your app's sandbox client ID and secret and the sandbox login/API URLs shown in the developer portal. Set `PUBLIC_BASE_URL=http://localhost:3000`, add `http://localhost:3000/oauth/procore/callback` as a redirect URI on the sandbox app, run `npm run dev`, and use MCP Inspector.

### Endpoint notes
Procore paths and parameters were checked against code generated from Procore's OpenAPI spec and against Procore's guides; the live reference site couldn't be reached during the build. Points worth confirming in the sandbox:
- Budget `detail_rows` column keys are dynamic, depending on the view's columns. The tool returns every numeric column it finds and totals them.
- Submittal status filtering is done by status **name** on our side, because Procore only filters by numeric status ID.
- RFI `filters[status]` values are assumed to be `open`, `closed` and `draft`.

If a dedicated tool misbehaves, `procore_api_get` can reach any GET endpoint while it's fixed.

## Security checklist
- [x] Secrets only in Vercel env vars; `.env.local` git-ignored; `.env.example` has no values
- [x] Tokens, codes and Procore token responses never logged (`lib/log.ts` strips token-like fields)
- [x] Exact-match redirect URIs (loopback port is the only exception, per RFC 8252)
- [x] PKCE S256 required, `plain` rejected
- [x] Constant-time comparisons for PKCE and client fingerprints
- [x] `Cache-Control: no-store` on token responses
- [x] Domain allowlist at sign-in **and** every refresh
- [x] `procore_api_get` GET-only with strict path validation
- [x] `procore_read_file` downloads only from `*.procore.com` (plus S3/CloudFront when Procore redirects there), sends the Procore token only to `*.procore.com`, caps size at 30 MB, stores nothing
- [x] Standard users: the only writes are draft creation on 8 fixed endpoints (`lib/procore-drafts.ts`), behind `ENABLE_DRAFTS`, with draft status forced
- [x] Full-access users (`FULL_ACCESS_USERS` only): create/update on documented endpoints via `lib/procore-write.ts`; no DELETE and no delete-like actions; checked again on every call; audited
- [x] A test fails if any file other than the OAuth, Redis, draft and write modules makes a write request
- [x] `npm audit`: 0 vulnerabilities at time of build
