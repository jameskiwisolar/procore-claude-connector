/**
 * The ONLY code in this connector that writes to Procore.
 *
 * It can create items in their Draft state on a fixed list of endpoints, and
 * nothing else: no updates, no status changes, no submit/approve/send, no
 * deletes. The draft status is set here, after the caller's fields, so it
 * cannot be overridden. A person must open the draft in Procore to review and
 * submit it.
 *
 * Enabled for everyone when ENABLE_DRAFTS=true, and always for FULL_ACCESS_USERS.
 */
import { getConfig } from "./config";
import { assertCompanyAllowed, ProcoreApiError, ReauthRequired, type Session } from "./procore";
import { audit } from "./log";

export type DraftKind = "rfi" | "subcontract" | "purchase_order" | "subcontract_line_item" | "purchase_order_line_item" | "potential_change_order" | "pco_line_item" | "direct_cost";

/** Exact endpoints drafts may be created on (path patterns, POST only). */
export const DRAFT_ENDPOINTS: Record<DraftKind, RegExp> = {
  rfi: /^\/rest\/v1\.0\/projects\/\d+\/rfis$/,
  subcontract: /^\/rest\/v1\.0\/work_order_contracts$/,
  purchase_order: /^\/rest\/v1\.0\/purchase_order_contracts$/,
  subcontract_line_item: /^\/rest\/v1\.0\/work_order_contracts\/\d+\/line_items$/,
  purchase_order_line_item: /^\/rest\/v1\.0\/purchase_order_contracts\/\d+\/line_items$/,
  potential_change_order: /^\/rest\/v1\.0\/potential_change_orders$/,
  pco_line_item: /^\/rest\/v1\.0\/potential_change_orders\/\d+\/line_items$/,
  direct_cost: /^\/rest\/v1\.1\/projects\/\d+\/direct_costs$/,
};

export class DraftsDisabled extends Error {}

export type AccessLevel = "read" | "drafts" | "full";

/** What this person may do: full access (named users), drafts (everyone, if enabled) or read-only. */
export function accessLevel(email: string): AccessLevel {
  const cfg = getConfig();
  if (cfg.fullAccessUsers.includes(email.toLowerCase())) return "full";
  return cfg.enableDrafts ? "drafts" : "read";
}

export function draftsEnabled(): boolean {
  return getConfig().enableDrafts;
}

export function assertMayDraft(session: Session): void {
  if (accessLevel(session.user.email) === "read") throw new DraftsDisabled("Creating drafts is switched off for this connector.");
}

/** Pull Procore's validation messages out of an error body, without echoing anything huge. */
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

export async function postDraft<T = Record<string, unknown>>(
  session: Session,
  kind: DraftKind,
  path: string,
  companyId: string,
  body: unknown,
): Promise<T> {
  assertMayDraft(session);
  if (!DRAFT_ENDPOINTS[kind].test(path)) throw new Error(`Refusing to write: ${path} is not an allowed draft endpoint for ${kind}`);
  assertCompanyAllowed(companyId);
  const cfg = getConfig();
  const started = Date.now();

  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(cfg.procoreApiBase + path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.procoreToken}`,
          "Procore-Company-Id": companyId,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25_000),
      });
    } catch {
      // Unknown whether Procore created it — don't retry a create.
      throw new ProcoreApiError(503, "Couldn't reach Procore. Check Procore before trying again, in case the draft was created.");
    }
    // 429 means Procore didn't process it, so one retry is safe.
    if (res.status === 429 && attempt === 0) {
      const ra = Number(res.headers.get("Retry-After"));
      await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 && ra <= 10 ? ra * 1000 : 1000));
      continue;
    }
    break;
  }
  res = res!;
  const data = (await res.json().catch(() => null)) as unknown;
  audit("draft", { user: session.user.email, kind, company_id: companyId, status: res.status, id: (data as { id?: number } | null)?.id, ms: Date.now() - started });

  if (res.status === 401) {
    session.reauthRequired = true;
    throw new ReauthRequired();
  }
  if (res.status === 403) throw new ProcoreApiError(403, "Your Procore account isn't allowed to create this (check your permission level on that Procore tool).");
  if (res.status === 400 || res.status === 422) {
    const why = procoreErrors(data);
    throw new ProcoreApiError(res.status, `Procore rejected the draft${why ? `: ${why}` : ""}. Nothing was created.`);
  }
  if (res.status === 429) throw new ProcoreApiError(429, "Procore's rate limit was reached; nothing was created. Try again in a minute.");
  if (!res.ok) throw new ProcoreApiError(res.status, `Procore returned HTTP ${res.status}. Check Procore before retrying, in case the draft was created.`);
  return data as T;
}
