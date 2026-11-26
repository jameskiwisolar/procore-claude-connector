/**
 * End-to-end: register → authorise → mock Procore login → callback → token →
 * /mcp tools/list + tool calls → Procore expiry → refresh → call again.
 * Also: outsider rejected, Procore 401 → HTTP 401, permission differences.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { startMockProcore, type MockProcore } from "../mock-procore/server";
import * as F from "../mock-procore/fixtures";
import { resetConfigForTests } from "@/lib/config";
import * as oauth from "@/lib/oauth";
import { handleMcp } from "@/lib/mcp";
import { procoreGet, ProcoreApiError, type Session } from "@/lib/procore";
import { pkce, mcpResult } from "../helpers";
import { seal } from "@/lib/crypto";
import { clearCimdCacheForTests } from "@/lib/clients";

const BASE = "https://mcp.test";
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
let mock: MockProcore;

beforeAll(async () => {
  mock = await startMockProcore();
  process.env.PROCORE_LOGIN_BASE = mock.url;
  process.env.PROCORE_API_BASE = mock.url;
  resetConfigForTests();
});
afterAll(async () => {
  await mock.close();
});

async function registerClient(redirect = CLAUDE_CB) {
  const res = await oauth.register(
    new Request(`${BASE}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude", token_endpoint_auth_method: "none" }),
    }),
  );
  return { res, body: (await res.json()) as any };
}

/** Run the browser part of the flow. Returns the final redirect back to Claude. */
async function signIn(clientId: string, as: string, opts: { redirect?: string; deny?: boolean } = {}) {
  const { verifier, challenge } = pkce();
  const redirect = opts.redirect ?? CLAUDE_CB;
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "claude-state-123",
    resource: `${BASE}/mcp`,
  });
  const a = await oauth.authorize(new Request(`${BASE}/oauth/authorize?${q}`));
  expect(a.status).toBe(302);
  const toProcore = new URL(a.headers.get("location")!);
  expect(toProcore.origin + toProcore.pathname).toBe(`${mock.url}/oauth/authorize`);
  expect(toProcore.searchParams.get("redirect_uri")).toBe(`${BASE}/oauth/procore/callback`);
  toProcore.searchParams.set("mock_user", as);
  if (opts.deny) toProcore.searchParams.set("mock_deny", "1");

  const p = await fetch(toProcore, { redirect: "manual" });
  expect(p.status).toBe(302);
  const cb = await oauth.procoreCallback(new Request(p.headers.get("location")!));
  return { cb, verifier, redirect };
}

async function fullLogin(as: keyof typeof F.USERS = "james") {
  const { body: client } = await registerClient();
  const { cb, verifier } = await signIn(client.client_id, as);
  expect(cb.status).toBe(302);
  const back = new URL(cb.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(CLAUDE_CB);
  expect(back.searchParams.get("state")).toBe("claude-state-123");
  const tok = await oauth.token(
    new Request(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: back.searchParams.get("code")!,
        client_id: client.client_id,
        redirect_uri: CLAUDE_CB,
        code_verifier: verifier,
      }),
    }),
  );
  expect(tok.status).toBe(200);
  expect(tok.headers.get("cache-control")).toBe("no-store");
  return { client, tokens: (await tok.json()) as any };
}

let rpcId = 1;
async function mcp(accessToken: string | null, method: string, params: object = {}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  return handleMcp(new Request(`${BASE}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }) }));
}

async function callTool(accessToken: string, name: string, args: object = {}) {
  const res = await mcp(accessToken, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  const msg = await mcpResult(res);
  const result = msg.result;
  const text = result.content[0].text as string;
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { isError: !!result.isError, data, text };
}

describe("discovery", () => {
  it("serves protected resource and auth server metadata", async () => {
    const pr = (await oauth.protectedResourceMetadata().json()) as any;
    expect(pr).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE], bearer_methods_supported: ["header"] });
    const as = (await oauth.authServerMetadata().json()) as any;
    expect(as).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
    });
  });

  it("/mcp without a token returns 401 with resource_metadata", async () => {
    const res = await mcp(null, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
    const bad = await mcp("v1.garbage", "tools/list");
    expect(bad.status).toBe(401);
  });
});

describe("registration", () => {
  it("rejects redirect URIs not on the allowlist", async () => {
    const { res, body } = await registerClient("https://evil.example.com/cb");
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_redirect_uri");
  });
  it("issues a stateless public client", async () => {
    const { res, body } = await registerClient();
    expect(res.status).toBe(201);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.client_id).toMatch(/^v1\./);
    expect(body.redirect_uris).toEqual([CLAUDE_CB]);
  });
});

describe("authorise errors", () => {
  it("shows a page (no redirect) for an unknown client or redirect", async () => {
    const bad = await oauth.authorize(new Request(`${BASE}/oauth/authorize?client_id=nope&redirect_uri=${encodeURIComponent(CLAUDE_CB)}`));
    expect(bad.status).toBe(400);
    expect(bad.headers.get("location")).toBeNull();
    const { body: client } = await registerClient();
    const wrong = await oauth.authorize(
      new Request(`${BASE}/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent("https://claude.com/api/mcp/auth_callback")}`),
    );
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("location")).toBeNull();
  });
  it("rejects plain PKCE with a redirect error", async () => {
    const { body: client } = await registerClient();
    const q = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CLAUDE_CB,
      code_challenge: "x".repeat(43),
      code_challenge_method: "plain",
      state: "s",
    });
    const res = await oauth.authorize(new Request(`${BASE}/oauth/authorize?${q}`));
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("invalid_request");
    expect(loc.searchParams.get("state")).toBe("s");
  });
  it("passes Procore cancellation back as access_denied", async () => {
    const { body: client } = await registerClient();
    const { cb } = await signIn(client.client_id, "james", { deny: true });
    const loc = new URL(cb.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("claude-state-123");
  });
});

describe("domain allowlist at sign-in", () => {
  it("refuses a non-kiwisolar.co.nz Procore user and issues no code", async () => {
    const { body: client } = await registerClient();
    const { cb } = await signIn(client.client_id, "outsider");
    expect(cb.status).toBe(403);
    expect(cb.headers.get("location")).toBeNull();
    expect(await cb.text()).toContain("only for Kiwi Solar staff");
  });
});

describe("token endpoint", () => {
  it("rejects wrong verifier, wrong client and wrong redirect", async () => {
    const { body: client } = await registerClient();
    const { cb, verifier } = await signIn(client.client_id, "james");
    const code = new URL(cb.headers.get("location")!).searchParams.get("code")!;
    const attempt = async (over: Record<string, string>) => {
      const res = await oauth.token(
        new Request(`${BASE}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: CLAUDE_CB, code_verifier: verifier, ...over }),
        }),
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    expect((await attempt({ code_verifier: "z".repeat(43) })).body.error).toBe("invalid_grant");
    expect((await attempt({ client_id: "other" })).body.error).toBe("invalid_grant");
    expect((await attempt({ redirect_uri: "https://claude.com/api/mcp/auth_callback" })).body.error).toBe("invalid_grant");
    const ok = await attempt({}); // JSON body also accepted
    expect(ok.status).toBe(200);
    expect(ok.body.token_type).toBe("Bearer");
  });
  it("rejects a refresh token used as an access token and vice versa", async () => {
    const { tokens } = await fullLogin();
    expect((await mcp(tokens.refresh_token, "tools/list")).status).toBe(401);
    const res = await oauth.token(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.access_token }),
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toBe("invalid_grant");
  });
  it("unsupported grant", async () => {
    const res = await oauth.token(new Request(`${BASE}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials" }) }));
    expect(((await res.json()) as any).error).toBe("unsupported_grant_type");
  });
});

describe("full flow with tools, expiry and refresh", () => {
  it("works end to end", async () => {
    const { client, tokens } = await fullLogin("james");

    // tools/list
    const listRes = await mcp(tokens.access_token, "tools/list");
    expect(listRes.status).toBe(200);
    const list = await mcpResult(listRes);
    const names = list.result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(
      [
        "procore_api_get",
        "procore_find_project",
        "procore_get_budget",
        "procore_get_file",
        "procore_get_project",
        "procore_get_rfi",
        "procore_get_submittal",
        "procore_list_budget_views",
        "procore_list_change_orders",
        "procore_list_commitments",
        "procore_list_companies",
        "procore_list_company_users",
        "procore_list_daily_logs",
        "procore_list_documents",
        "procore_list_manpower",
        "procore_list_project_users",
        "procore_list_projects",
        "procore_list_rfis",
        "procore_list_submittals",
        "procore_read_file",
        "procore_search_api",
        "procore_whoami",
      ].sort(),
    );
    for (const t of list.result.tools) {
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    }

    // two tools
    const me = await callTool(tokens.access_token, "procore_whoami");
    expect(me.data).toEqual({ id: 1001, login: "james@kiwisolar.co.nz", name: "James Hammond" });
    const find = await callTool(tokens.access_token, "procore_find_project", { query: "waitoki" });
    expect(find.data.matches[0]).toMatchObject({ id: F.WAITOKI_ID, project_number: "805", name: "Waitoki Solar Farm" });

    // Procore token expires early → our /mcp answers HTTP 401 so Claude refreshes
    mock.expireAccessTokens();
    const expired = await mcp(tokens.access_token, "tools/call", { name: "procore_whoami", arguments: {} });
    expect(expired.status).toBe(401);
    expect(expired.headers.get("www-authenticate")).toContain("resource_metadata=");

    // refresh
    const ref = await oauth.token(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
      }),
    );
    expect(ref.status).toBe(200);
    const fresh = (await ref.json()) as any;
    expect(fresh.refresh_token).not.toBe(tokens.refresh_token);
    const again = await callTool(fresh.access_token, "procore_whoami");
    expect(again.data.login).toBe("james@kiwisolar.co.nz");

    // the old refresh token no longer works (Procore rotated its refresh token)
    const reuse = await oauth.token(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
      }),
    );
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as any).error).toBe("invalid_grant");
  });

  it("an expired access token is rejected with 401", async () => {
    const t = seal("access", {
      cid: "x",
      procore_token: "p",
      procore_expires_at: 0,
      user: { id: 1, email: "a@kiwisolar.co.nz", name: "a" },
      exp: Math.floor(Date.now() / 1000) - 5,
    });
    expect((await mcp(t, "tools/list")).status).toBe(401);
  });

  it("a user deactivated in Procore loses access at refresh", async () => {
    const { tokens } = await fullLogin("brandon");
    mock.deactivate("brandon");
    const res = await oauth.token(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
      }),
    );
    expect(((await res.json()) as any).error).toBe("invalid_grant");
  });
});

describe("tools against fixtures", () => {
  let token: string;
  let pmToken: string;
  const P = { project_id: F.WAITOKI_ID };
  beforeAll(async () => {
    token = (await fullLogin("james")).tokens.access_token;
    pmToken = (await fullLogin("brandon")).tokens.access_token;
  });

  it("companies are limited to the allowlist", async () => {
    const r = await callTool(token, "procore_list_companies");
    expect(r.data.items).toEqual([{ id: F.COMPANY_ID, name: "Kiwi Solar Limited", is_active: true }]);
  });

  it("refuses a company not on the allowlist", async () => {
    const r = await callTool(token, "procore_list_projects", { company_id: String(F.OTHER_COMPANY_ID) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not enabled");
  });

  it("lists and gets projects; sends Procore-Company-Id", async () => {
    const all = await callTool(token, "procore_list_projects", { status: "All" });
    expect(all.data.count).toBe(2);
    const active = await callTool(token, "procore_list_projects", {});
    expect(active.data.items.map((p: any) => p.name)).toEqual(["Waitoki Solar Farm"]);
    expect(active.data.items[0].stage).toBe("Course of Construction");
    const byNum = await callTool(token, "procore_find_project", { query: "790" });
    expect(byNum.data.matches[0].name).toBe("Kaitaia Rooftop Array");
    const p = await callTool(token, "procore_get_project", P);
    expect(p.data.address).toBe("1 Waitoki Road");
    const last = mock.requests.filter((r) => r.path.startsWith("/rest/v1.0/projects/")).at(-1)!;
    expect(last.companyHeader).toBe(String(F.COMPANY_ID));
  });

  it("RFIs: open by default, days_overdue, ball in court me, detail", async () => {
    const open = await callTool(token, "procore_list_rfis", P);
    expect(open.data.items.map((r: any) => r.number)).toEqual(["RFI-012", "RFI-013"]);
    const r12 = open.data.items[0];
    expect(r12.ball_in_court).toEqual(["Brandon Pm"]);
    expect(r12.days_overdue).toBeGreaterThan(0);
    expect(open.data.items[1].days_overdue).toBeUndefined();
    expect(r12.link).toContain(`/${F.WAITOKI_ID}/project/rfi/show/501`);
    const mine = await callTool(token, "procore_list_rfis", { ...P, ball_in_court_me: true });
    expect(mine.data.items.map((r: any) => r.number)).toEqual(["RFI-013"]);
    const all = await callTool(token, "procore_list_rfis", { ...P, status: "all" });
    expect(all.data.total).toBe(3);
    const detail = await callTool(token, "procore_get_rfi", { ...P, rfi_id: 501 });
    expect(detail.data.questions[0].attachments[0].name).toBe("geotech-blockC.pdf");
    expect(detail.data.questions[0].answers[0].official).toBe(false);
    expect(detail.data.distribution).toEqual(["James Hammond", "Brandon Pm"]);
  });

  it("submittals", async () => {
    const all = await callTool(token, "procore_list_submittals", P);
    expect(all.data.items).toHaveLength(2);
    expect(all.data.items[0].approvers[0]).toMatchObject({ name: "James Hammond", response: "Pending" });
    const approved = await callTool(token, "procore_list_submittals", { ...P, status: "approved" });
    expect(approved.data.items.map((s: any) => s.title)).toEqual(["Inverter shop drawings"]);
    const one = await callTool(token, "procore_get_submittal", { ...P, submittal_id: 701 });
    expect(one.data.attachments[0].name).toBe("modules.pdf");
  });

  it("budget: defaults to Procore Standard Budget, numbers and totals", async () => {
    const views = await callTool(token, "procore_list_budget_views", P);
    expect(views.data.items).toHaveLength(2);
    const b = await callTool(token, "procore_get_budget", P);
    expect(b.data.budget_view.id).toBe(String(F.BUDGET_VIEW_ID));
    expect(b.data.currency).toBe("NZD");
    expect(b.data.rows[0]).toMatchObject({ cost_code: "01-100 General Requirements", category: "Labour", original_budget_amount: 120000, revised_budget: 125000 });
    expect(b.data.totals.original_budget_amount).toBe(2620000);
    expect(b.data.totals.projected_over_under).toBe(-1499.75);
    expect(b.data.columns).toContain("Revised Budget");
  });

  it("a PM-level user is limited by their own Procore permissions", async () => {
    const b = await callTool(pmToken, "procore_get_budget", P);
    expect(b.isError).toBe(true);
    expect(b.text).toContain("doesn't have permission");
    const rfis = await callTool(pmToken, "procore_list_rfis", P);
    expect(rfis.isError).toBe(false);
    const who = mock.requests.filter((r) => r.path === "/rest/v1.0/budget_views").map((r) => r.user);
    expect(who).toContain("brandon");
  });

  it("commitments and change orders", async () => {
    const c = await callTool(token, "procore_list_commitments", P);
    expect(c.data.count).toBe(2);
    expect(c.data.totals.revised_contract).toBe(2075000);
    expect(c.data.items[0]).toMatchObject({ type: "subcontract", vendor: "Northland Piling Ltd", retainage_percent: 10 });
    const po = await callTool(token, "procore_list_commitments", { ...P, type: "po" });
    expect(po.data.items.map((x: any) => x.number)).toEqual(["PO-014"]);
    const co = await callTool(token, "procore_list_change_orders", P);
    expect(co.data.count).toBe(3);
    expect(co.data.total_amount).toBe(50000);
    const pending = await callTool(token, "procore_list_change_orders", { ...P, status: "pending" });
    expect(pending.data.items.map((x: any) => x.title)).toEqual(["Rock drilling"]);
  });

  it("daily logs work for a date range (the AnythingMCP bug)", async () => {
    const r = await callTool(token, "procore_list_daily_logs", { ...P, start_date: "2026-11-16", end_date: "2026-11-18" });
    expect(r.data.counts.manpower_logs).toBe(3); // includes the pending entry
    expect(r.data.counts.notes_logs).toBe(1);
    expect(r.data.logs.weather_logs[0]).toMatchObject({ sky: "Overcast" });
    expect(r.data.unavailable.accident_logs).toContain("permission");
    const req = mock.requests.filter((x) => x.path.endsWith("/manpower_logs")).at(-1)!;
    expect(req.query).toContain("start_date=2026-11-16");
    expect(req.query).toContain("end_date=2026-11-18");
    expect(req.query).not.toContain("filters%5Bstart_date");

    const single = await callTool(token, "procore_list_daily_logs", { ...P, start_date: "2026-11-17", log_types: ["notes_logs"] });
    expect(single.data.logs.notes_logs[0].comment).toBe("Rain stopped piling at 2pm");
    expect(Object.keys(single.data.counts)).toEqual(["notes_logs"]);

    const tooLong = await callTool(token, "procore_list_daily_logs", { ...P, start_date: "2026-01-01", end_date: "2026-12-31" });
    expect(tooLong.isError).toBe(true);
  });

  it("manpower with per-company totals", async () => {
    const r = await callTool(token, "procore_list_manpower", { ...P, start_date: "2026-11-16", end_date: "2026-11-20" });
    expect(r.data.count).toBe(4);
    expect(r.data.totals.total_man_hours).toBe(128);
    expect(r.data.totals.by_company[0]).toMatchObject({ company: "Northland Piling Ltd", workers: 10, man_hours: 88 });
  });

  it("directory, documents and files", async () => {
    const pu = await callTool(token, "procore_list_project_users", P);
    expect(pu.data.items[1]).toMatchObject({ name: "Brandon Pm", permission_template: "Project Manager", company: "Kiwi Solar Limited" });
    const cu = await callTool(token, "procore_list_company_users", { search: "brandon" });
    expect(cu.data.count).toBe(2);
    const root = await callTool(token, "procore_list_documents", P);
    expect(root.data.folders[0].name).toBe("Drawings");
    expect(root.data.files[0].name).toBe("Site induction.pdf");
    const sub = await callTool(token, "procore_list_documents", { ...P, folder_id: 3002 });
    expect(sub.data.path).toBe("Documents/Drawings");
    const f = await callTool(token, "procore_get_file", { ...P, file_id: 4001 });
    expect(f.data.download_url).toBe("https://storage.procore.test/v2?sig=2");
    expect(f.data.uploaded_by).toBe("Brandon Pm");
    expect(f.data.versions).toHaveLength(2);
  });

  it("procore_api_get escape hatch is GET-only and validated", async () => {
    const ok = await callTool(token, "procore_api_get", { path: "/rest/v1.0/punch_items", query: { project_id: F.WAITOKI_ID } });
    expect(ok.data.data[0].name).toBe("Loose cable tray");
    const bad = await callTool(token, "procore_api_get", { path: "/oauth/token" });
    expect(bad.isError).toBe(true);
    const abs = await callTool(token, "procore_api_get", { path: "https://evil.com/rest/v1.0/me" });
    expect(abs.isError).toBe(true);
  });

  it("procore_search_api finds endpoints and procore_api_get pages through them", async () => {
    const s = await callTool(token, "procore_search_api", { query: "punch items" });
    expect(s.data.results.map((r: any) => r.path)).toContain("/rest/v1.0/punch_items");
    const all = await callTool(token, "procore_api_get", { path: "/rest/v1.0/punch_items", query: { project_id: F.WAITOKI_ID }, all_pages: true });
    expect(all.data).toMatchObject({ count: 1, truncated: false });
    const notList = await callTool(token, "procore_api_get", { path: `/rest/v1.0/projects/${F.WAITOKI_ID}`, all_pages: true });
    expect(notList.isError).toBe(true);
    expect(notList.text).toContain("doesn't return a list");
    const ph = await callTool(token, "procore_api_get", { path: "/rest/v1.0/projects/{project_id}/rfis" });
    expect(ph.text).toContain("placeholders");
  });

  it("detail: full returns raw objects", async () => {
    const r = await callTool(token, "procore_list_rfis", { ...P, detail: "full" });
    expect(r.data.items[0].questions).toBeDefined();
  });
});

describe("reading file contents", () => {
  let token: string;
  const P = { project_id: F.WAITOKI_ID };
  beforeAll(async () => {
    token = (await fullLogin("james")).tokens.access_token;
  });
  async function read(args: object) {
    const res = await mcp(token, "tools/call", { name: "procore_read_file", arguments: args });
    expect(res.status).toBe(200);
    const msg = await mcpResult(res);
    const content = msg.result.content as any[];
    let header: any = null;
    try {
      header = JSON.parse(content[0].text);
    } catch {}
    return { isError: !!msg.result.isError, header, content, body: content.slice(1).map((c) => c.text ?? "").join("") };
  }

  it("PDF: text by page, latest version, page ranges", async () => {
    const r = await read({ ...P, file_id: 4101 });
    expect(r.isError).toBe(false);
    expect(r.header).toMatchObject({ name: "RFP - Waitoki Solar Farm.pdf", type: "pdf", pages_total: 3, version: 2, uploaded_by: "Brandon Pm" });
    expect(r.body).toContain("--- Page 1 ---");
    expect(r.body).toContain("Capacity: 32 MWp DC");
    expect(r.body).toContain("Retention: 5 percent");
    const p2 = await read({ ...P, file_id: 4101, pages: "2" });
    expect(p2.body).toContain("Practical completion: 31 December 2027");
    expect(p2.body).not.toContain("Capacity");
    expect(p2.header.pages_read).toBe("2-2");
  });

  it("PDF: stops at the size limit and says which pages come next", async () => {
    const r = await read({ ...P, file_id: 4101, max_chars: 1000 });
    expect(r.header.pages_read).toBe("1-1");
    expect(r.header.next_pages).toBe("2-3");
    const next = await read({ ...P, file_id: 4101, pages: r.header.next_pages });
    expect(next.body).toContain("Milestone 30");
  });

  it("Excel: every sheet as rows, or one sheet", async () => {
    const r = await read({ ...P, file_id: 4102 });
    expect(r.header).toMatchObject({ type: "xlsx", sheets: ["Pricing", "Exclusions"] });
    expect(r.body).toContain("=== Sheet: Pricing");
    expect(r.body).toContain("1.2\tPV modules\t1200000");
    expect(r.body).toContain("grid connection fees");
    const one = await read({ ...P, file_id: 4102, sheet: "exclusions" });
    expect(one.body).not.toContain("Piling");
    const bad = await read({ ...P, file_id: 4102, sheet: "Nope" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("Sheets: Pricing, Exclusions");
  });

  it("Word: text", async () => {
    const r = await read({ ...P, file_id: 4103 });
    expect(r.header.type).toBe("docx");
    expect(r.body).toContain("Clause 14: Retention of 10 percent");
  });

  it("images are passed through as images", async () => {
    const r = await read({ ...P, file_id: 4104 });
    expect(r.header.type).toBe("image");
    expect(r.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(r.content[1].data.length).toBeGreaterThan(20);
  });

  it("long text comes back in parts with next_offset", async () => {
    const r = await read({ ...P, file_id: 4105, max_chars: 5000 });
    expect(r.header).toMatchObject({ type: "text", chars_returned: "0-5000", next_offset: 5000 });
    expect(r.body.length).toBe(5000);
    const more = await read({ ...P, file_id: 4105, max_chars: 5000, offset: 5000 });
    expect(more.header.chars_returned).toBe("5000-10000");
  });

  it("unsupported types explain themselves", async () => {
    const r = await read({ ...P, file_id: 4106 });
    expect(r.isError).toBe(false);
    expect(r.header.type).toBe("unsupported");
    expect(r.header.note).toContain(".dwg");
  });

  it("reads an attachment by URL, following Procore redirects", async () => {
    const r = await read({ url: `${mock.url}/storage/redirect-subcontract.docx?sig=ok`, name: "Piling Subcontract.docx" });
    // the redirect drops the query string, so the mock refuses the signature: proves redirects are followed and errors explained
    expect(r.content[0].text).toMatch(/wouldn't serve that file/);
    const direct = await read({ url: `${mock.url}/storage/subcontract.docx?sig=ok` });
    expect(direct.body).toContain("Clause 14");
  });

  it("never downloads from non-Procore hosts, even via redirect", async () => {
    const r = await read({ url: "https://evil.example.com/file.pdf" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Only files stored in Procore");
    const via = await read({ url: `${mock.url}/storage/redirect-evil?sig=ok` });
    expect(via.isError).toBe(true);
    expect(via.content[0].text).toContain("evil.example.com");
    const ftp = await read({ url: "ftp://storage.procore.com/x" });
    expect(ftp.isError).toBe(true);
  });

  it("expired links give a clear message; input is validated", async () => {
    const r = await read({ url: `${mock.url}/storage/expired?sig=old` });
    expect(r.content[0].text).toContain("expire");
    const none = await read({ ...P });
    expect(none.content[0].text).toContain("file_id");
    const noProject = await read({ file_id: 4101 });
    expect(noProject.content[0].text).toContain("project_id is required");
  });
});

describe("draft creation (ENABLE_DRAFTS)", () => {
  let token: string;
  let pmToken: string;
  const P = { project_id: F.WAITOKI_ID };
  beforeAll(async () => {
    process.env.ENABLE_DRAFTS = "true";
    resetConfigForTests();
    token = (await fullLogin("james")).tokens.access_token;
    pmToken = (await fullLogin("brandon")).tokens.access_token;
  });
  afterAll(() => {
    delete process.env.ENABLE_DRAFTS;
    resetConfigForTests();
  });
  const lastPost = () => mock.posts.at(-1)!;

  it("draft tools appear only when enabled, and are marked as making changes", async () => {
    const list = await mcpResult(await mcp(token, "tools/list"));
    const drafts = list.result.tools.filter((t: any) => t.name.startsWith("procore_draft_"));
    expect(drafts.map((t: any) => t.name).sort()).toEqual([
      "procore_draft_commitment",
      "procore_draft_direct_cost",
      "procore_draft_potential_change_order",
      "procore_draft_rfi",
    ]);
    for (const t of drafts) expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    const init = await mcpResult(
      await mcp(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }),
    );
    expect(init.result.instructions).toContain("CREATE DRAFTS ONLY");

    process.env.ENABLE_DRAFTS = "false";
    resetConfigForTests();
    const off = await mcpResult(await mcp(token, "tools/list"));
    expect(off.result.tools.some((t: any) => t.name.startsWith("procore_draft_"))).toBe(false);
    process.env.ENABLE_DRAFTS = "true";
    resetConfigForTests();
  });

  it("RFI: always a draft, manager defaults to me, status can't be overridden", async () => {
    const r = await callTool(token, "procore_draft_rfi", {
      ...P,
      subject: "Inverter pad levels",
      question: "Please confirm finished floor level for inverter pads in block C.",
      assignee_ids: [1002],
      cost_impact: { status: "tbd" },
      status: "open", // not in the schema: must be ignored
      draft: false, // not in the schema: must be ignored
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ created: "draft RFI", number: "RFI-014", status: "draft" });
    expect(r.data.next_step).toContain("DRAFT");
    expect(r.data.link).toContain("/rfi/show/");
    expect(r.data.warning).toBeUndefined();
    const sent = lastPost();
    expect(sent.path).toBe(`/rest/v1.0/projects/${F.WAITOKI_ID}/rfis`);
    expect(sent.body.rfi).toMatchObject({ draft: true, rfi_manager_id: 1001, assignee_ids: [1002], question: { body: expect.stringContaining("inverter pads") } });
    expect(sent.body.rfi.status).toBeUndefined();
  });

  it("warns loudly if Procore ever returns a non-draft", async () => {
    const r = await callTool(token, "procore_draft_rfi", { ...P, subject: "MOCK_IGNORES_DRAFT", question: "x".repeat(10) });
    expect(r.data.warning).toContain("did not report this RFI as a draft");
  });

  it("passes Procore's validation reason back and says nothing was created", async () => {
    const r = await callTool(token, "procore_draft_rfi", { ...P, subject: "MOCK_422", question: "x".repeat(10) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("subject is too vague");
    expect(r.text).toContain("Nothing was created");
  });

  it("subcontract: status Draft, not executed, line items added, failures reported", async () => {
    const before = mock.posts.length;
    const r = await callTool(token, "procore_draft_commitment", {
      ...P,
      type: "subcontract",
      title: "Trenching subcontract",
      vendor_id: 5,
      retainage_percent: 10,
      line_items: [
        { description: "Trenching 2.4 km", amount: 120000 },
        { description: "MOCK_FAIL", amount: 1 },
      ],
    });
    expect(r.data).toMatchObject({ created: "draft subcontract", status: "Draft", vendor: "Northland Piling Ltd" });
    expect(r.data.line_items[0]).toMatchObject({ ok: true });
    expect(r.data.line_items[1]).toMatchObject({ ok: false });
    expect(r.data.line_items_note).toContain("1 line item");
    const posted = mock.posts.slice(before);
    expect(posted[0].body.work_order_contract).toMatchObject({ status: "Draft", executed: false, retainage_percent: "10", title: "Trenching subcontract" });
    expect(posted[1].path).toMatch(/^\/rest\/v1\.0\/work_order_contracts\/\d+\/line_items$/);
    expect(posted[1].body.line_item).toMatchObject({ description: "Trenching 2.4 km", amount: "120000" });
  });

  it("purchase order respects the user's own Procore permissions", async () => {
    const r = await callTool(pmToken, "procore_draft_commitment", { ...P, type: "purchase_order", title: "Cable drums" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("isn't allowed to create this");
    const ok = await callTool(token, "procore_draft_commitment", { ...P, type: "purchase_order", title: "Cable drums", payment_terms: "20th of month" });
    expect(ok.data).toMatchObject({ created: "draft purchase order", status: "Draft" });
    expect(lastPost().body.purchase_order_contract).toMatchObject({ status: "Draft", payment_terms: "20th of month" });
  });

  it("potential change order: status draft against a contract", async () => {
    const r = await callTool(token, "procore_draft_potential_change_order", {
      ...P,
      contract_id: 801,
      title: "Extra rock breaking",
      line_items: [{ description: "Rock breaker hire", quantity: 3, unit_cost: 2500, uom: "day" }],
    });
    expect(r.data).toMatchObject({ created: "draft potential change order", status: "draft" });
    const pco = mock.posts.filter((x) => x.path === "/rest/v1.0/potential_change_orders").at(-1)!;
    expect(pco.body).toMatchObject({ project_id: F.WAITOKI_ID, contract_id: 801, change_order: { status: "draft", title: "Extra rock breaking" } });
    expect(lastPost().body.line_item).toMatchObject({ quantity: "3", unit_cost: "2500", uom: "day" });
  });

  it("direct cost: status draft, invoice number required for invoices", async () => {
    const missing = await callTool(token, "procore_draft_direct_cost", {
      ...P,
      direct_cost_type: "invoice",
      vendor_id: 6,
      line_items: [{ wbs_code_id: 10, amount: 100 }],
    });
    expect(missing.text).toContain("invoice_number is required");
    const r = await callTool(token, "procore_draft_direct_cost", {
      ...P,
      direct_cost_type: "invoice",
      vendor_id: 6,
      invoice_number: "INV-2231",
      line_items: [
        { wbs_code_id: 10, amount: 1500.5, description: "Fencing hire" },
        { wbs_code_id: 11, amount: 499.5 },
      ],
    });
    expect(r.data).toMatchObject({ created: "draft direct cost", status: "draft", total: 2000, invoice_number: "INV-2231" });
    expect(lastPost().body.direct_cost).toMatchObject({ status: "draft", direct_cost_type: "invoice", vendor_id: 6 });
  });

  it("every write the connector made went to an allowed draft endpoint", async () => {
    const allowed = [
      /^\/rest\/v1\.0\/projects\/\d+\/rfis$/,
      /^\/rest\/v1\.0\/(work_order|purchase_order)_contracts(\/\d+\/line_items)?$/,
      /^\/rest\/v1\.0\/potential_change_orders(\/\d+\/line_items)?$/,
      /^\/rest\/v1\.1\/projects\/\d+\/direct_costs$/,
    ];
    expect(mock.posts.length).toBeGreaterThan(5);
    for (const p of mock.posts.filter((x) => x.user === "brandon" || !process.env.FULL_ACCESS_USERS)) expect(allowed.some((re) => re.test(p.path)), p.path).toBe(true);
  });
});

describe("full access (FULL_ACCESS_USERS)", () => {
  let jamesToken: string;
  let pmToken: string;
  const P = { project_id: F.WAITOKI_ID };
  beforeAll(async () => {
    process.env.ENABLE_DRAFTS = "true";
    process.env.FULL_ACCESS_USERS = "james@kiwisolar.co.nz";
    resetConfigForTests();
    jamesToken = (await fullLogin("james")).tokens.access_token;
    pmToken = (await fullLogin("brandon")).tokens.access_token;
  });
  afterAll(() => {
    delete process.env.ENABLE_DRAFTS;
    delete process.env.FULL_ACCESS_USERS;
    resetConfigForTests();
  });
  const names = async (tok: string) => (await mcpResult(await mcp(tok, "tools/list"))).result.tools.map((t: any) => t.name) as string[];

  it("only the full-access user sees the write tools; everyone else gets read + drafts", async () => {
    const j = await names(jamesToken);
    expect(j).toContain("procore_api_write");
    expect(j).toContain("procore_search_write_api");
    expect(j).toContain("procore_draft_rfi");
    const b = await names(pmToken);
    expect(b).not.toContain("procore_api_write");
    expect(b).not.toContain("procore_search_write_api");
    expect(b).toContain("procore_draft_rfi");
    const tools = (await mcpResult(await mcp(jamesToken, "tools/list"))).result.tools;
    expect(tools.find((t: any) => t.name === "procore_api_write").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    const init = await mcpResult(await mcp(jamesToken, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }));
    expect(init.result.instructions).toContain("FULL ACCESS");
    const initB = await mcpResult(await mcp(pmToken, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }));
    expect(initB.result.instructions).not.toContain("FULL ACCESS");
  });

  it("a standard user can't call the write tool even by name", async () => {
    const res = await mcpResult(
      await mcp(pmToken, "tools/call", { name: "procore_api_write", arguments: { method: "PATCH", path: `/rest/v1.0/projects/${F.WAITOKI_ID}/rfis/501`, body: { rfi: { subject: "x" } } } }),
    );
    expect(res.error ?? res.result?.isError).toBeTruthy();
    expect(mock.posts.some((p) => p.user === "brandon" && p.method === "PATCH")).toBe(false);
  });

  it("search finds create/update endpoints with their body fields, and no deletes", async () => {
    const r = await callTool(jamesToken, "procore_search_write_api", { query: "reply to RFI" });
    const reply = r.data.results.find((x: any) => x.path.endsWith("/rfis/{rfi_id}/replies"));
    expect(reply).toMatchObject({ method: "POST" });
    expect(reply.body).toContain("*reply{body, official");
    const del = await callTool(jamesToken, "procore_search_write_api", { query: "delete recycle destroy rfi" });
    // Only "restore/retrieve recycled" (which bring items back) may mention those words.
    expect(del.data.results.every((x: any) => /\/(restore|retrieve)$/.test(x.path) || !/recycle|destroy|delete/i.test(x.path + x.summary))).toBe(true);
  });

  it("full-access user can reply to and update an RFI", async () => {
    const reply = await callTool(jamesToken, "procore_api_write", {
      method: "POST",
      path: `/rest/v1.0/projects/${F.WAITOKI_ID}/rfis/501/replies`,
      body: { reply: { body: "Minimum embedment 2.2 m per engineer's memo.", official: true } },
    });
    expect(reply.isError).toBe(false);
    expect(reply.data).toMatchObject({ done: true, http_status: 201, endpoint: "Create RFI Reply", result: { official: true } });
    const upd = await callTool(jamesToken, "procore_api_write", {
      method: "PATCH",
      path: `/rest/v1.0/projects/${F.WAITOKI_ID}/rfis/501`,
      body: { rfi: { due_date: "2026-12-05" } },
    });
    expect(upd.data.result).toMatchObject({ id: 501, due_date: "2026-12-05" });
    const sent = mock.posts.at(-1)!;
    expect(sent).toMatchObject({ method: "PATCH", user: "james", body: { rfi: { due_date: "2026-12-05" } } });
  });

  it("deleting is impossible: no DELETE method, delete-like and undocumented paths refused", async () => {
    const del = await mcpResult(
      await mcp(jamesToken, "tools/call", { name: "procore_api_write", arguments: { method: "DELETE", path: `/rest/v1.0/projects/${F.WAITOKI_ID}/rfis/501` } }),
    );
    expect(del.error ?? del.result?.isError).toBeTruthy();
    const recycle = await callTool(jamesToken, "procore_api_write", { method: "PATCH", path: `/rest/v1.0/projects/${F.WAITOKI_ID}/rfis/501/recycle`, body: {} });
    expect(recycle.isError).toBe(true);
    expect(recycle.text).toContain("never performs");
    const undocumented = await callTool(jamesToken, "procore_api_write", { method: "POST", path: `/rest/v1.0/projects/${F.WAITOKI_ID}/secret_admin_thing`, body: {} });
    expect(undocumented.isError).toBe(true);
    expect(undocumented.text).toContain("isn't a documented Procore create/update endpoint");
    expect(mock.posts.some((p) => p.method === "DELETE")).toBe(false);
    expect(mock.posts.some((p) => /recycle|secret_admin/.test(p.path))).toBe(false);
  });

  it("passes Procore's rejection back and says nothing changed", async () => {
    const r = await callTool(jamesToken, "procore_api_write", {
      method: "POST",
      path: `/rest/v1.0/projects/${F.WAITOKI_ID}/rfis/501/replies`,
      body: { reply: { official: false } },
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("body can't be blank");
    expect(r.text).toContain("Nothing was changed");
  });
});

describe("Procore error mapping", () => {
  const session = (): Session => ({ user: { id: 1, email: "a@kiwisolar.co.nz", name: "a" }, procoreToken: "bad", reauthRequired: false });
  it("401 flags re-auth", async () => {
    const s = session();
    await expect(procoreGet(s, "/rest/v1.0/me")).rejects.toThrow(/re-authentication/);
    expect(s.reauthRequired).toBe(true);
  });
  it("429 retries once then explains", async () => {
    const { tokens } = await fullLogin();
    // Use a real Procore token from inside our access token via a tool call path instead:
    const r = await callTool(tokens.access_token, "procore_api_get", { path: `/rest/v1.0/projects/${F.WAITOKI_ID}/ratelimited` });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("rate limit");
    const hits = mock.requests.filter((x) => x.path.endsWith("/ratelimited")).length;
    expect(hits).toBe(2);
  });
  it("404 and 5xx messages", async () => {
    const { tokens } = await fullLogin();
    const r = await callTool(tokens.access_token, "procore_get_rfi", { project_id: F.WAITOKI_ID, rfi_id: 999 });
    expect(r.text).toContain("Not found");
    expect(new ProcoreApiError(500, "x").status).toBe(500);
  });
});

describe("CIMD clients", () => {
  it("accepts an https client_id on an allowed host whose document lists the redirect", async () => {
    clearCimdCacheForTests();
    const cimdUrl = "https://claude.ai/oauth/mcp-oauth-client-metadata";
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
      if (String(input) === cimdUrl) {
        return new Response(JSON.stringify({ client_id: cimdUrl, client_name: "Claude", redirect_uris: [CLAUDE_CB] }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      return realFetch(input, init);
    });
    try {
      const { cb } = await signIn(cimdUrl, "james");
      expect(cb.status).toBe(302);
      expect(new URL(cb.headers.get("location")!).searchParams.get("code")).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });
  it("refuses CIMD hosts that aren't allowlisted", async () => {
    const res = await oauth.authorize(
      new Request(`${BASE}/oauth/authorize?client_id=${encodeURIComponent("https://evil.example.com/meta")}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}`),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });
});
