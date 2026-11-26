/**
 * Full-access writes: create and update (POST / PATCH / PUT) on any documented
 * Procore endpoint, for FULL_ACCESS_USERS only. DELETE is not supported at all,
 * and delete-like actions (recycle, destroy, remove, trash…) are refused.
 * Every write must match an endpoint in lib/procore-write-catalog.json, which is
 * generated from Procore's published API with deletes already excluded.
 */
import { getConfig } from "./config";
import { assertCompanyAllowed, ProcoreApiError, ReauthRequired, type Session } from "./procore";
import { accessLevel, DraftsDisabled } from "./procore-drafts";
import { audit } from "./log";
import writeCatalogJson from "./procore-write-catalog.json";

export type WriteMethod = "POST" | "PATCH" | "PUT";

export interface WriteEntry {
  m: WriteMethod;
  p: string;
  s: string;
  a: string;
  r?: string[];
  b?: string;
  d?: string;
}

const catalog = writeCatalogJson as { generated: string; count: number; endpoints: WriteEntry[] };
export const WRITE_ENDPOINTS: WriteEntry[] = catalog.endpoints;

export const DELETE_LIKE = /(^|[/_])(recycle|recycle_bin|destroy|bulk_destroy|delete|bulk_delete|remove|trash|purge|discard|erase)([/_]|$)/i;

const compiled = WRITE_ENDPOINTS.map((e) => ({
  e,
  re: new RegExp("^" + e.p.replace(/[.]/g, "\\.").replace(/\{[^}]+\}/g, "[A-Za-z0-9_-]+") + "$"),
}));

/** The documented endpoint this concrete method + path corresponds to, if any. */
export function matchWriteEndpoint(method: WriteMethod, path: string): WriteEntry | undefined {
  const hits = compiled.filter((c) => c.e.m === method && c.re.test(path)).map((c) => c.e);
  // Prefer the most specific template (fewest placeholders).
  return hits.sort((a, b) => (a.p.match(/\{/g)?.length ?? 0) - (b.p.match(/\{/g)?.length ?? 0))[0];
}

export class WriteRefused extends Error {}

export function assertFullAccess(session: Session): void {
  if (accessLevel(session.user.email) !== "full") {
    throw new DraftsDisabled("Full editing isn't enabled for your account. You can create drafts instead.");
  }
}

function procoreErrors(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const b = body as Record<string, unknown>;
  const e = b.errors ?? b.error ?? b.message;
  let text = "";
  if (typeof e === "string") text = e;
  else if (Array.isArray(e)) text = e.map(String).join("; ");
  else if (e && typeof e === "object")
    text = Object.entries(e as Record<string, unknown>)
      .map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(", ") : String(v)}`)
      .join("; ");
  return text.slice(0, 600);
}

export async function procoreWrite(
  session: Session,
  method: WriteMethod,
  path: string,
  companyId: string,
  opts: { query?: Record<string, string | number | boolean>; body?: unknown },
): Promise<{ status: number; data: unknown; endpoint: WriteEntry }> {
  assertFullAccess(session);
  if (!["POST", "PATCH", "PUT"].includes(method)) throw new WriteRefused("Only POST, PATCH and PUT are allowed. Deleting is never possible through this connector.");
  if (DELETE_LIKE.test(path)) throw new WriteRefused("That looks like a delete/recycle/remove action, which this connector never performs. Do it in Procore.");
  const endpoint = matchWriteEndpoint(method, path);
  if (!endpoint) {
    throw new WriteRefused(`${method} ${path} isn't a documented Procore create/update endpoint. Use procore_search_write_api to find the right one.`);
  }
  assertCompanyAllowed(companyId);

  const cfg = getConfig();
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query ?? {})) qs.append(k, String(v));
  const url = cfg.procoreApiBase + path + (qs.size ? `?${qs}` : "");
  const started = Date.now();

  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${session.procoreToken}`,
          "Procore-Company-Id": companyId,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(25_000),
      });
    } catch {
      throw new ProcoreApiError(503, "Couldn't reach Procore. Check Procore before retrying, in case the change was made.");
    }
    if (res.status === 429 && attempt === 0) {
      const ra = Number(res.headers.get("Retry-After"));
      await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 && ra <= 10 ? ra * 1000 : 1000));
      continue;
    }
    break;
  }
  res = res!;
  const data = (await res.json().catch(() => null)) as unknown;
  audit("write", {
    user: session.user.email,
    method,
    path,
    endpoint: endpoint.p,
    company_id: companyId,
    status: res.status,
    id: (data as { id?: number } | null)?.id,
    ms: Date.now() - started,
  });

  if (res.status === 401) {
    session.reauthRequired = true;
    throw new ReauthRequired();
  }
  if (res.status === 403) throw new ProcoreApiError(403, "Your Procore account isn't allowed to make this change.");
  if (res.status === 404) throw new ProcoreApiError(404, "Not found — check the IDs in the path.");
  if (res.status === 400 || res.status === 422) {
    const why = procoreErrors(data);
    throw new ProcoreApiError(res.status, `Procore rejected the change${why ? `: ${why}` : ""}. Nothing was changed.`);
  }
  if (res.status === 429) throw new ProcoreApiError(429, "Procore's rate limit was reached; nothing was changed. Try again in a minute.");
  if (!res.ok) throw new ProcoreApiError(res.status, `Procore returned HTTP ${res.status}. Check Procore before retrying, in case the change was made.`);
  return { status: res.status, data, endpoint };
}
