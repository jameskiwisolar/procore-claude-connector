/** Kiwi Solar's server acting as an OAuth client of Procore. */
import { getConfig, ENDPOINTS } from "./config";
import { emailDomainAllowed } from "./access";
import type { ProcoreUser } from "./crypto";

export interface ProcoreTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // unix seconds
}

export class ProcoreAuthError extends Error {
  constructor(
    message: string,
    readonly kind: "invalid_grant" | "upstream" | "forbidden_domain",
  ) {
    super(message);
  }
}

export function procoreCallbackUrl(): string {
  return getConfig().publicBaseUrl + ENDPOINTS.procoreCallback;
}

export function procoreAuthorizeUrl(state: string): string {
  const cfg = getConfig();
  const u = new URL(cfg.procoreLoginBase + "/oauth/authorize");
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cfg.procoreClientId);
  u.searchParams.set("redirect_uri", procoreCallbackUrl());
  u.searchParams.set("state", state);
  return u.toString();
}

async function tokenRequest(params: Record<string, string>): Promise<ProcoreTokens> {
  const cfg = getConfig();
  const body = new URLSearchParams({ ...params, client_id: cfg.procoreClientId, client_secret: cfg.procoreClientSecret });
  let res: Response;
  try {
    res = await fetch(cfg.procoreLoginBase + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new ProcoreAuthError("Could not reach Procore", "upstream");
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    // 400/401 from Procore's token endpoint means the code or refresh token is no good.
    if (res.status === 400 || res.status === 401) throw new ProcoreAuthError(String(data.error ?? "invalid_grant"), "invalid_grant");
    throw new ProcoreAuthError(`Procore token endpoint returned ${res.status}`, "upstream");
  }
  if (typeof data.access_token !== "string") throw new ProcoreAuthError("Procore returned no access token", "upstream");
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
  const createdAt = typeof data.created_at === "number" ? data.created_at : Math.floor(Date.now() / 1000);
  return {
    access_token: data.access_token,
    refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : params.refresh_token ?? "",
    expires_at: Math.min(createdAt, Math.floor(Date.now() / 1000)) + expiresIn,
  };
}

export function exchangeProcoreCode(code: string): Promise<ProcoreTokens> {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: procoreCallbackUrl() });
}

export function refreshProcoreToken(refreshToken: string): Promise<ProcoreTokens> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
}

/** GET /rest/v1.0/me and enforce the email-domain allowlist. */
export async function fetchProcoreUser(accessToken: string): Promise<ProcoreUser> {
  const cfg = getConfig();
  let res: Response;
  try {
    res = await fetch(cfg.procoreApiBase + "/rest/v1.0/me", {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new ProcoreAuthError("Could not reach Procore", "upstream");
  }
  if (res.status === 401) throw new ProcoreAuthError("Procore rejected the token", "invalid_grant");
  if (!res.ok) throw new ProcoreAuthError(`Procore /me returned ${res.status}`, "upstream");
  const me = (await res.json()) as { id?: number; login?: string; name?: string };
  if (typeof me.id !== "number" || typeof me.login !== "string") throw new ProcoreAuthError("Procore /me response was unexpected", "upstream");
  const user: ProcoreUser = { id: me.id, email: me.login.toLowerCase(), name: me.name?.trim() || me.login };
  if (!emailDomainAllowed(user.email)) {
    throw new ProcoreAuthError(`Procore user ${user.email} is not in an allowed email domain`, "forbidden_domain");
  }
  return user;
}
