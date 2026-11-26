/**
 * Read-only Procore REST client (plan §5).
 * Only GET requests exist in this file — there is deliberately no way to
 * POST/PATCH/PUT/DELETE to Procore anywhere in the codebase.
 */
import { getConfig } from "./config";
import { companyAllowed } from "./access";
import type { ProcoreUser } from "./crypto";

/** Per-request session passed to tool handlers via authInfo.extra. */
export interface Session {
  user: ProcoreUser;
  procoreToken: string;
  /** Set when Procore returns 401 so the /mcp route can answer HTTP 401 (Claude then refreshes). */
  reauthRequired: boolean;
  tool?: string;
}

export type QueryValue = string | number | boolean | null | undefined | Array<string | number>;
export type Query = Record<string, QueryValue>;

export class ProcoreApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ProcoreApiError";
  }
}

export class ReauthRequired extends Error {
  constructor() {
    super("Procore session expired — re-authentication required");
    this.name = "ReauthRequired";
  }
}

export interface PageResult<T = unknown> {
  data: T;
  total: number | null;
  page: number;
  perPage: number;
  hasNext: boolean;
}

export const DEFAULT_PER_PAGE = 100;
export const FETCH_ALL_CAP = 1000;

export function buildQuery(query: Query = {}): URLSearchParams {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) for (const item of v) qs.append(k.endsWith("[]") ? k : `${k}[]`, String(item));
    else qs.append(k, String(v));
  }
  return qs;
}

export function assertCompanyAllowed(companyId: string | number | undefined): void {
  if (companyId === undefined) return;
  if (!/^\d+$/.test(String(companyId))) throw new ProcoreApiError(400, `company_id must be a numeric Procore ID (got "${companyId}")`);
  if (!companyAllowed(companyId)) {
    throw new ProcoreApiError(403, `Company ${companyId} is not enabled for this connector. Use procore_list_companies to see the allowed companies.`);
  }
}

function errorFor(status: number, retryAfter?: string | null): ProcoreApiError {
  if (status === 403)
    return new ProcoreApiError(403, "Your Procore account doesn't have permission for this (or the app isn't installed in that company).");
  if (status === 404) return new ProcoreApiError(404, "Not found. Check the IDs — or the item may be in a different project or company.");
  if (status === 429)
    return new ProcoreApiError(429, `Procore's rate limit was reached. Wait ${retryAfter ? `${retryAfter} seconds` : "a minute"} and try again.`);
  if (status >= 500) return new ProcoreApiError(status, "Procore is having trouble — try again.");
  if (status === 400 || status === 422) return new ProcoreApiError(status, "Procore rejected the request (a filter or parameter isn't valid for this endpoint).");
  return new ProcoreApiError(status, `Procore returned HTTP ${status}.`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET a Procore path. `path` must start with /rest/. */
export async function procoreGet<T = unknown>(
  session: Session,
  path: string,
  opts: { companyId?: string | number; query?: Query; page?: number; perPage?: number; paginate?: boolean } = {},
): Promise<PageResult<T>> {
  if (!path.startsWith("/rest/")) throw new Error("procoreGet path must start with /rest/");
  assertCompanyAllowed(opts.companyId);

  const cfg = getConfig();
  const query: Query = { ...opts.query };
  const paginate = opts.paginate !== false;
  const page = opts.page ?? 1;
  const perPage = Math.min(opts.perPage ?? DEFAULT_PER_PAGE, DEFAULT_PER_PAGE);
  if (paginate) {
    query.page = page;
    query.per_page = perPage;
  }
  const qs = buildQuery(query).toString();
  const url = cfg.procoreApiBase + path + (qs ? `?${qs}` : "");
  const headers: Record<string, string> = { Authorization: `Bearer ${session.procoreToken}`, Accept: "application/json" };
  if (opts.companyId !== undefined) headers["Procore-Company-Id"] = String(opts.companyId);

  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(25_000) });
    } catch {
      throw new ProcoreApiError(503, "Couldn't reach Procore — try again.");
    }
    if (res.status === 429 && attempt === 0) {
      const ra = Number(res.headers.get("Retry-After"));
      const wait = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1000;
      if (wait <= 10_000) {
        await sleep(wait);
        continue;
      }
    }
    break;
  }
  res = res!;

  if (res.status === 401) {
    session.reauthRequired = true;
    throw new ReauthRequired();
  }
  if (!res.ok) throw errorFor(res.status, res.headers.get("Retry-After"));

  const data = (await res.json()) as T;
  const totalH = res.headers.get("Total");
  const total = totalH != null && totalH !== "" ? Number(totalH) : null;
  const perPageH = Number(res.headers.get("Per-Page")) || perPage;
  const link = res.headers.get("Link") ?? "";
  const hasNext = /rel="?next"?/.test(link) || (total != null && page * perPageH < total);
  return { data, total, page, perPage: perPageH, hasNext };
}

/** Follow pages until done or `cap` items, whichever comes first. */
export async function fetchAll<T = unknown>(
  session: Session,
  path: string,
  opts: { companyId?: string | number; query?: Query; cap?: number } = {},
): Promise<{ items: T[]; total: number | null; truncated: boolean }> {
  const cap = opts.cap ?? FETCH_ALL_CAP;
  const items: T[] = [];
  let page = 1;
  let total: number | null = null;
  for (;;) {
    const r = await procoreGet<T[]>(session, path, { ...opts, page, perPage: DEFAULT_PER_PAGE });
    if (!Array.isArray(r.data)) throw new ProcoreApiError(500, "Procore returned an unexpected (non-list) response.");
    total = r.total;
    items.push(...r.data);
    if (items.length >= cap) return { items: items.slice(0, cap), total, truncated: true };
    if (!r.hasNext || r.data.length === 0) return { items, total, truncated: false };
    page++;
  }
}
