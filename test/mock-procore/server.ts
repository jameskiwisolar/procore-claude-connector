/**
 * A small mock of Procore's login + REST API for tests and local development.
 * Behaves like Procore where it matters to us:
 *  - authorization-code + refresh-token grants; refresh tokens rotate (old ones stop working)
 *  - Procore-Company-Id header required on company data
 *  - page/per_page with Total, Per-Page and Link headers
 *  - daily logs: top-level start_date/end_date or log_date; anything else returns only "today"
 *  - "brandon" (project-manager template) gets 403 on budget and commitments
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import * as F from "./fixtures";
import { makeSampleFiles } from "./files";

export const MOCK_TODAY = "2026-11-20";
const CLIENT_ID = "mock-procore-client";
const CLIENT_SECRET = "mock-procore-secret";

interface Grant {
  user: F.MockUserKey;
  redirect_uri: string;
}

export interface MockProcore {
  url: string;
  clientId: string;
  clientSecret: string;
  close(): Promise<void>;
  /** Make every issued Procore access token return 401 (simulates expiry/revocation). */
  expireAccessTokens(): void;
  /** Make a user's next refresh fail as if deactivated in Procore. */
  deactivate(user: F.MockUserKey): void;
  requests: { method: string; path: string; query: string; companyHeader: string | null; user?: string }[];
  /** Bodies of every POST to a REST endpoint (drafts). */
  posts: { path: string; user?: string; body: any; method?: string }[];
}

export async function startMockProcore(port = 0): Promise<MockProcore> {
  const codes = new Map<string, Grant>();
  const access = new Map<string, F.MockUserKey>();
  const refresh = new Map<string, F.MockUserKey>();
  const deactivated = new Set<F.MockUserKey>();
  const requests: MockProcore["requests"] = [];
  const posts: MockProcore["posts"] = [];
  let nextId = 50_000;
  const tok = () => randomBytes(24).toString("hex");
  const storage = await makeSampleFiles();
  let baseUrl = "";
  const FILE_IDS: Record<string, string> = { "4101": "rfp.pdf", "4102": "pricing.xlsx", "4103": "subcontract.docx", "4104": "photo.png", "4105": "notes.txt", "4106": "drawing.dwg" };

  function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  function paged(res: ServerResponse, url: URL, items: unknown[]) {
    const page = Number(url.searchParams.get("page") ?? 1);
    const per = Math.min(Number(url.searchParams.get("per_page") ?? 100), 100);
    const slice = items.slice((page - 1) * per, page * per);
    const headers: Record<string, string> = { Total: String(items.length), "Per-Page": String(per) };
    if (page * per < items.length) {
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      headers.Link = `<${next}>; rel="next"`;
    }
    send(res, 200, slice, headers);
  }

  async function body(req: IncomingMessage): Promise<URLSearchParams> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return new URLSearchParams(Buffer.concat(chunks).toString());
  }

  function issue(user: F.MockUserKey) {
    const a = tok();
    const r = tok();
    access.set(a, user);
    refresh.set(r, user);
    return { access_token: a, token_type: "Bearer", expires_in: 5400, refresh_token: r, created_at: Math.floor(Date.now() / 1000) };
  }

  function dateFiltered<T extends { date: string }>(url: URL, items: T[]): T[] {
    const q = url.searchParams;
    const logDate = q.get("log_date");
    const start = q.get("start_date");
    const end = q.get("end_date");
    if (logDate) return items.filter((i) => i.date === logDate);
    if (start && end) return items.filter((i) => i.date >= start && i.date <= end);
    return items.filter((i) => i.date === MOCK_TODAY); // Procore's default: today only
  }

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const path = url.pathname;

    // ------------------------------------------------------------ OAuth
    if (path === "/oauth/authorize" && req.method === "GET") {
      if (url.searchParams.get("client_id") !== CLIENT_ID) return send(res, 400, { error: "invalid_client" });
      const redirectUri = url.searchParams.get("redirect_uri")!;
      const state = url.searchParams.get("state") ?? "";
      const as = url.searchParams.get("mock_user") as F.MockUserKey | null;
      const deny = url.searchParams.get("mock_deny");
      if (deny) {
        const u = new URL(redirectUri);
        u.searchParams.set("error", "access_denied");
        u.searchParams.set("state", state);
        res.writeHead(302, { Location: u.toString() });
        return res.end();
      }
      if (!as) {
        // Interactive login page for manual testing (MCP Inspector / Claude via tunnel).
        const link = (k: string) => {
          const u = new URL(url);
          u.searchParams.set("mock_user", k);
          return u.pathname + u.search;
        };
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end(`<!doctype html><title>Mock Procore login</title><body style="font-family:system-ui;max-width:480px;margin:10vh auto">
<h2>Mock Procore sign-in</h2><p>Choose who to sign in as:</p><ul>
${Object.entries(F.USERS)
  .map(([k, u]) => `<li><a href="${link(k)}">${u.name} (${u.login})</a></li>`)
  .join("")}
</ul><p><a href="${link("x")}&mock_deny=1">Cancel</a></p></body>`);
      }
      if (!(as in F.USERS)) return send(res, 400, { error: "unknown mock user" });
      const code = tok();
      codes.set(code, { user: as, redirect_uri: redirectUri });
      const u = new URL(redirectUri);
      u.searchParams.set("code", code);
      u.searchParams.set("state", state);
      res.writeHead(302, { Location: u.toString() });
      return res.end();
    }

    if (path === "/oauth/token" && req.method === "POST") {
      const p = await body(req);
      if (p.get("client_id") !== CLIENT_ID || p.get("client_secret") !== CLIENT_SECRET) return send(res, 401, { error: "invalid_client" });
      if (p.get("grant_type") === "authorization_code") {
        const g = codes.get(p.get("code") ?? "");
        codes.delete(p.get("code") ?? "");
        if (!g || g.redirect_uri !== p.get("redirect_uri")) return send(res, 400, { error: "invalid_grant" });
        return send(res, 200, issue(g.user));
      }
      if (p.get("grant_type") === "refresh_token") {
        const rt = p.get("refresh_token") ?? "";
        const user = refresh.get(rt);
        refresh.delete(rt); // rotation: single use
        if (!user || deactivated.has(user)) return send(res, 400, { error: "invalid_grant" });
        return send(res, 200, issue(user));
      }
      return send(res, 400, { error: "unsupported_grant_type" });
    }

    // ------------------------------------------------------------ storage (signed links, like storage.procore.com)
    if (path.startsWith("/storage/") && req.method === "GET") {
      requests.push({ method: "GET", path, query: url.search, companyHeader: null, user: req.headers.authorization ? "bearer" : undefined });
      const key = path.slice("/storage/".length);
      if (key === "expired") return send(res, 403, { error: "expired" });
      if (key === "redirect-evil") {
        res.writeHead(302, { Location: "https://evil.example.com/steal" });
        return res.end();
      }
      if (key.startsWith("redirect-")) {
        res.writeHead(302, { Location: `${baseUrl}/storage/${key.slice("redirect-".length)}` });
        return res.end();
      }
      const f = storage[key];
      if (!f || url.searchParams.get("sig") !== "ok") return send(res, 403, { error: "bad signature" });
      res.writeHead(200, { "Content-Type": f.type, "Content-Length": String(f.body.length) });
      return res.end(f.body);
    }

    // ------------------------------------------------------------ REST writes (draft creation only)
    if ((req.method === "POST" || req.method === "PATCH" || req.method === "PUT" || req.method === "DELETE") && path.startsWith("/rest/")) {
      const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
      const who = auth ? access.get(auth[1]) : undefined;
      if (!who) return send(res, 401, { errors: "unauthorized" });
      if (req.headers["procore-company-id"] !== String(F.COMPANY_ID)) return send(res, 400, { errors: "Procore-Company-Id header missing" });
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      } catch {
        return send(res, 400, { errors: "bad json" });
      }
      posts.push({ path, user: who, body, method: req.method! });
      if (req.method === "DELETE") return send(res, 500, { errors: "MOCK: a DELETE reached Procore — this must never happen" });
      const pm = F.USERS[who].role !== "admin";
      const id = nextId++;
      const pidStr = String(F.WAITOKI_ID);
      if (req.method === "PATCH" && new RegExp(`^/rest/v1\\.0/projects/${pidStr}/rfis/\\d+$`).test(path)) {
        const rfiId = Number(path.split("/").pop());
        const base = F.rfis.find((r) => r.id === rfiId);
        if (!base) return send(res, 404, { errors: "not found" });
        return send(res, 200, { ...base, ...(body.rfi ?? {}), id: rfiId });
      }
      if (req.method === "POST" && new RegExp(`^/rest/v1\\.0/projects/${pidStr}/rfis/\\d+/replies$`).test(path)) {
        if (!body.reply?.body) return send(res, 422, { errors: { body: ["can't be blank"] } });
        return send(res, 201, { id, body: body.reply.body, official: !!body.reply.official, created_by: { id: F.USERS[who].id, name: F.USERS[who].name } });
      }
      if (req.method !== "POST") return send(res, 404, { errors: `mock: no ${req.method} route for ${path}` });
      if (path === `/rest/v1.0/projects/${pidStr}/rfis`) {
        const r = body.rfi ?? {};
        const errs: Record<string, string[]> = {};
        if (!r.subject) errs.subject = ["can't be blank"];
        if (r.subject === "MOCK_422") errs.subject = ["is too vague"];
        if (!r.question?.body) errs.question = ["can't be blank"];
        if (!r.rfi_manager_id) errs.rfi_manager = ["must exist"];
        if (Object.keys(errs).length) return send(res, 422, { errors: errs });
        const draft = r.subject === "MOCK_IGNORES_DRAFT" ? false : r.draft === true;
        return send(res, 201, { id, number: "14", full_number: "RFI-014", subject: r.subject, draft, status: draft ? "draft" : "open", rfi_manager: { id: r.rfi_manager_id, name: "James Hammond" }, assignees: [] });
      }
      if (path === "/rest/v1.0/work_order_contracts" || path === "/rest/v1.0/purchase_order_contracts") {
        if (pm) return send(res, 403, { errors: "forbidden" });
        const c = body.work_order_contract ?? body.purchase_order_contract;
        if (!c?.title) return send(res, 422, { errors: { title: ["can't be blank"] } });
        return send(res, 201, { id, number: c.number ?? "SC-099", title: c.title, status: c.status, vendor: c.vendor_id ? { id: c.vendor_id, name: "Northland Piling Ltd" } : null });
      }
      if (/^\/rest\/v1\.0\/(work_order|purchase_order)_contracts\/\d+\/line_items$/.test(path) || /^\/rest\/v1\.0\/potential_change_orders\/\d+\/line_items$/.test(path)) {
        const li = body.line_item ?? {};
        if (li.description === "MOCK_FAIL") return send(res, 422, { errors: { cost_code: ["is invalid"] } });
        return send(res, 201, { id, description: li.description, amount: li.amount });
      }
      if (path === "/rest/v1.0/potential_change_orders") {
        if (pm) return send(res, 403, { errors: "forbidden" });
        return send(res, 201, { id, number: "001", title: body.change_order?.title, status: body.change_order?.status });
      }
      if (path === `/rest/v1.1/projects/${pidStr}/direct_costs`) {
        if (pm) return send(res, 403, { errors: "forbidden" });
        const d = body.direct_cost ?? {};
        const total = (d.line_items ?? []).reduce((a: number, li: any) => a + (li.manual_amount ?? 0), 0);
        return send(res, 201, { id, invoice_number: d.invoice_number, status: d.status, vendor: { id: d.vendor_id, name: "Sunpower Supplies NZ" }, grand_total: String(total) });
      }
      return send(res, 404, { errors: `mock: no POST route for ${path}` });
    }

    // ------------------------------------------------------------ REST reads
    if (req.method !== "GET") return send(res, 405, { error: "mock: method not supported" });
    const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    const userKey = auth ? access.get(auth[1]) : undefined;
    const companyHeader = (req.headers["procore-company-id"] as string | undefined) ?? null;
    requests.push({ method: req.method!, path, query: url.search, companyHeader, user: userKey });
    if (!userKey) return send(res, 401, { errors: "unauthorized" });
    const user = F.USERS[userKey];

    if (path === "/rest/v1.0/me") return send(res, 200, { id: user.id, login: user.login, name: user.name });
    if (path === "/rest/v1.0/companies") return paged(res, url, F.companies);

    if (companyHeader !== String(F.COMPANY_ID)) return send(res, 400, { errors: "Procore-Company-Id header missing or wrong" });

    const restricted = user.role !== "admin";
    const pid = String(F.WAITOKI_ID);
    const projectParam = url.searchParams.get("project_id");
    let m: RegExpExecArray | null;

    if (path === "/rest/v1.1/projects") {
      const st = url.searchParams.get("filters[by_status]") ?? "Active";
      const items = F.projects.filter((p) => st === "All" || (st === "Active" ? p.active : !p.active));
      return paged(res, url, items);
    }
    if ((m = /^\/rest\/v1\.0\/projects\/(\d+)$/.exec(path))) {
      const p = F.projects.find((x) => String(x.id) === m![1]);
      return p ? send(res, 200, { ...p, address: "1 Waitoki Road" }) : send(res, 404, { errors: "not found" });
    }
    if (path === `/rest/v1.0/projects/${pid}/rfis`) {
      let items = F.rfis;
      const st = url.searchParams.get("filters[status]");
      if (st) items = items.filter((r) => r.status === st);
      const bic = url.searchParams.get("filters[ball_in_court_id]");
      if (bic) items = items.filter((r) => r.ball_in_courts.some((b) => String(b.id) === bic));
      return paged(res, url, items);
    }
    if ((m = new RegExp(`^/rest/v1\\.0/projects/${pid}/rfis/(\\d+)$`).exec(path))) {
      const r = F.rfis.find((x) => String(x.id) === m![1]);
      return r ? send(res, 200, r) : send(res, 404, {});
    }
    if (path === `/rest/v1.1/projects/${pid}/submittals`) return paged(res, url, F.submittals);
    if ((m = new RegExp(`^/rest/v1\\.1/projects/${pid}/submittals/(\\d+)$`).exec(path))) {
      const s = F.submittals.find((x) => String(x.id) === m![1]);
      return s ? send(res, 200, s) : send(res, 404, {});
    }
    if (path === "/rest/v1.0/budget_views" && projectParam === pid) {
      if (restricted) return send(res, 403, { errors: "forbidden" });
      return paged(res, url, F.budgetViews);
    }
    if (path === `/rest/v1.0/budget_views/${F.BUDGET_VIEW_ID}/detail_rows` && projectParam === pid) {
      if (restricted) return send(res, 403, { errors: "forbidden" });
      return paged(res, url, F.budgetRows);
    }
    if (path === `/rest/v1.0/budget_views/${F.BUDGET_VIEW_ID}/budget_detail_columns` && projectParam === pid) {
      return send(res, 200, F.budgetColumns);
    }
    if (path === "/rest/v1.0/work_order_contracts" && projectParam === pid) {
      if (restricted) return send(res, 403, { errors: "forbidden" });
      return paged(res, url, F.workOrders);
    }
    if (path === "/rest/v1.0/purchase_order_contracts" && projectParam === pid) {
      if (restricted) return send(res, 403, { errors: "forbidden" });
      return paged(res, url, F.purchaseOrders);
    }
    if (path === `/rest/v1.0/projects/${pid}/commitment_change_orders`) return send(res, 200, F.commitmentChangeOrders);
    if (path === `/rest/v1.0/projects/${pid}/prime_change_orders`) return send(res, 200, F.primeChangeOrders);
    if (path === `/rest/v1.0/projects/${pid}/manpower_logs`) {
      let items = dateFiltered(url, F.manpowerLogs);
      const st = url.searchParams.get("filters[status]") ?? "approved"; // Procore defaults to approved only
      if (st !== "all") items = items.filter((x) => x.status === st);
      return paged(res, url, items);
    }
    if (path === `/rest/v1.0/projects/${pid}/notes_logs`) return paged(res, url, dateFiltered(url, F.notesLogs));
    if (path === `/rest/v1.0/projects/${pid}/weather_logs`) return paged(res, url, dateFiltered(url, F.weatherLogs));
    if (path === `/rest/v1.0/projects/${pid}/accident_logs`) return send(res, 403, { errors: "forbidden" });
    if ((m = new RegExp(`^/rest/v1\\.0/projects/${pid}/(\\w+_logs)$`).exec(path))) return paged(res, url, []);
    if (path === `/rest/v1.0/projects/${pid}/users`) {
      const s = url.searchParams.get("filters[search]")?.toLowerCase();
      return paged(res, url, s ? F.projectUsers.filter((u) => JSON.stringify(u).toLowerCase().includes(s)) : F.projectUsers);
    }
    if (path === `/rest/v1.0/companies/${F.COMPANY_ID}/users`) return paged(res, url, F.projectUsers);
    if (path === "/rest/v1.0/folders" && projectParam === pid) return send(res, 200, F.rootFolder);
    if (path === "/rest/v1.0/folders/3002" && projectParam === pid) return send(res, 200, F.drawingsFolder);
    if (path === "/rest/v1.0/files/4001" && projectParam === pid) return send(res, 200, F.file4001);
    if ((m = /^\/rest\/v1\.0\/files\/(41\d\d)$/.exec(path)) && projectParam === pid) {
      const key = FILE_IDS[m[1]];
      if (!key) return send(res, 404, {});
      const f = storage[key];
      return send(res, 200, {
        id: Number(m[1]),
        name: f.name,
        name_with_path: `Waitoki Solar Farm/Tender Documents/${f.name}`,
        size: f.body.length,
        file_versions: [
          { id: 1, number: 1, url: `${baseUrl}/storage/expired?sig=old`, created_by: { id: 1001, name: "James Hammond" } },
          { id: 2, number: 2, url: `${baseUrl}/storage/${key}?sig=ok`, created_by: { id: 1002, name: "Brandon Pm" }, created_at: "2026-09-09T22:36:08Z" },
        ],
      });
    }
    if (path === "/rest/v1.0/punch_items" && projectParam === pid) return paged(res, url, [{ id: 1, name: "Loose cable tray" }]);
    if (path === `/rest/v1.0/projects/${pid}/ratelimited`) return send(res, 429, { errors: "slow down" }, { "Retry-After": "0" });

    return send(res, 404, { errors: `mock: no route for ${path}` });
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  baseUrl = `http://127.0.0.1:${actualPort}`;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    requests,
    posts,
    close: () => new Promise<void>((r) => server.close(() => r())),
    expireAccessTokens: () => access.clear(),
    deactivate: (u) => deactivated.add(u),
  };
}
