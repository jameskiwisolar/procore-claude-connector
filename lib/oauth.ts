/**
 * OAuth 2.1 authorisation server (towards Claude) — plan §4.3–4.7.
 * Each export is a plain (Request) => Promise<Response> handler; the Next.js
 * route files under app/ just re-export them.
 */
import { getConfig, ENDPOINTS } from "./config";
import {
  seal,
  unseal,
  TokenError,
  clientFingerprint,
  isValidCodeChallenge,
  verifyPkce,
  nowSeconds,
  randomId,
  safeEqual,
  type ProcoreUser,
} from "./crypto";
import { isAllowedRedirectUri } from "./redirects";
import { resolveClient, clientAllowsRedirect, ClientError } from "./clients";
import { json, oauthError, redirect, readParams, htmlPage } from "./http";
import {
  procoreAuthorizeUrl,
  exchangeProcoreCode,
  refreshProcoreToken,
  fetchProcoreUser,
  ProcoreAuthError,
  type ProcoreTokens,
} from "./procore-oauth";
import { consumeOnce, isRevoked } from "./store";
import { audit } from "./log";

const TX_TTL = 10 * 60;
const CODE_TTL = 2 * 60;
const ACCESS_MAX_TTL = 60 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;

// ---------------------------------------------------------------- discovery

export function protectedResourceMetadata(): Response {
  const base = getConfig().publicBaseUrl;
  return json({
    resource: base + ENDPOINTS.mcp,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    resource_name: "Kiwi Solar Procore Connector",
  });
}

export function authServerMetadata(): Response {
  const base = getConfig().publicBaseUrl;
  return json({
    issuer: base,
    authorization_endpoint: base + ENDPOINTS.authorize,
    token_endpoint: base + ENDPOINTS.token,
    registration_endpoint: base + ENDPOINTS.register,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    service_documentation: base + "/",
  });
}

// ------------------------------------------------------- dynamic registration

export async function register(req: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return oauthError("invalid_client_metadata", "Body must be JSON");
  }
  if (!body || typeof body !== "object") return oauthError("invalid_client_metadata", "Body must be a JSON object");

  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every((r) => typeof r === "string")) {
    return oauthError("invalid_redirect_uri", "redirect_uris is required");
  }
  if (redirectUris.length > 10) return oauthError("invalid_redirect_uri", "Too many redirect_uris");
  for (const r of redirectUris as string[]) {
    if (!isAllowedRedirectUri(r)) {
      audit("oauth.register.rejected", { redirect_uri: r });
      return oauthError("invalid_redirect_uri", `Redirect URI not allowed: ${r}`);
    }
  }
  const authMethod = body.token_endpoint_auth_method ?? "none";
  if (authMethod !== "none") {
    return oauthError("invalid_client_metadata", "Only public clients (token_endpoint_auth_method=none) are supported");
  }
  const grantTypes = Array.isArray(body.grant_types) ? body.grant_types : ["authorization_code", "refresh_token"];
  if (!grantTypes.every((g) => g === "authorization_code" || g === "refresh_token")) {
    return oauthError("invalid_client_metadata", "Unsupported grant_types");
  }
  const clientName = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : undefined;
  const clientId = seal("client", { redirect_uris: redirectUris as string[], client_name: clientName });
  audit("oauth.register", { client_name: clientName ?? null });

  return json(
    {
      client_id: clientId,
      client_id_issued_at: nowSeconds(),
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: grantTypes,
      response_types: ["code"],
    },
    201,
    { "Cache-Control": "no-store" },
  );
}

// ---------------------------------------------------------------- authorise

export async function authorize(req: Request): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const clientId = p.get("client_id");
  const redirectUri = p.get("redirect_uri");

  // 1. Validate the client and redirect URI. If either is bad, show a page; never redirect.
  let client;
  try {
    client = await resolveClient(clientId);
  } catch (e) {
    return htmlPage({
      title: "Connector needs to be re-added",
      message: "Claude sent a sign-in request this connector doesn't recognise. Remove the Procore connector in Claude and add it again.",
      detail: e instanceof ClientError ? e.message : undefined,
    });
  }
  if (!clientAllowsRedirect(client, redirectUri)) {
    return htmlPage({
      title: "Sign-in request not allowed",
      message: "The return address in this sign-in request isn't on the connector's allowlist.",
      detail: `redirect_uri: ${redirectUri ?? "(missing)"}`,
    });
  }

  // From here, errors can safely be returned to the client's redirect URI.
  const state = p.get("state");
  const back = (error: string, description: string) => {
    const u = new URL(redirectUri);
    u.searchParams.set("error", error);
    u.searchParams.set("error_description", description);
    if (state) u.searchParams.set("state", state);
    return redirect(u.toString());
  };

  if (p.get("response_type") !== "code") return back("unsupported_response_type", "response_type must be code");
  if (!state) return back("invalid_request", "state is required");
  // 2. PKCE S256 only (plain is rejected).
  if (p.get("code_challenge_method") !== "S256") return back("invalid_request", "code_challenge_method must be S256");
  const codeChallenge = p.get("code_challenge");
  if (!isValidCodeChallenge(codeChallenge)) return back("invalid_request", "code_challenge is missing or malformed");
  if (state.length > 1024) return back("invalid_request", "state is too long");

  // 3. Sealed transaction carried through Procore in the state parameter.
  const tx = seal("tx", {
    cid: clientFingerprint(client.clientId),
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    exp: nowSeconds() + TX_TTL,
  });

  // 4. Off to Procore.
  return redirect(procoreAuthorizeUrl(tx));
}

// --------------------------------------------------------- Procore callback

export async function procoreCallback(req: Request): Promise<Response> {
  const p = new URL(req.url).searchParams;

  // 1. Recover our transaction.
  let tx;
  try {
    tx = unseal("tx", p.get("state"));
  } catch (e) {
    const expired = e instanceof TokenError && e.reason === "expired";
    return htmlPage({
      title: expired ? "Sign-in took too long" : "Sign-in link isn't valid",
      message: expired
        ? "The sign-in window expired (10 minutes). Go back to Claude and click Connect again."
        : "This sign-in link couldn't be verified. Go back to Claude and click Connect again.",
    });
  }

  const back = (params: Record<string, string>) => {
    const u = new URL(tx.redirect_uri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    u.searchParams.set("state", tx.state);
    return redirect(u.toString());
  };

  // 2. User cancelled or Procore refused.
  if (p.get("error")) {
    audit("oauth.procore_denied", { error: p.get("error") });
    return back({ error: "access_denied", error_description: "Procore sign-in was cancelled or refused" });
  }
  const code = p.get("code");
  if (!code) return back({ error: "access_denied", error_description: "Procore returned no authorisation code" });

  // 3–5. Exchange, identify, check domain.
  let tokens: ProcoreTokens;
  let user: ProcoreUser;
  try {
    tokens = await exchangeProcoreCode(code);
    user = await fetchProcoreUser(tokens.access_token);
  } catch (e) {
    if (e instanceof ProcoreAuthError && e.kind === "forbidden_domain") {
      audit("oauth.signin.rejected_domain", { reason: "domain" });
      return htmlPage({
        status: 403,
        title: "This connector is only for Kiwi Solar staff",
        message:
          "You signed in to Procore with an account outside Kiwi Solar. Sign out of Procore, then click Connect in Claude again and use your @kiwisolar.co.nz Procore login.",
        retryHref: getConfig().procoreLoginBase + "/",
        retryLabel: "Open Procore to sign out",
      });
    }
    audit("oauth.signin.procore_error", { error: e instanceof Error ? e.message : "unknown" });
    return htmlPage({
      status: 502,
      title: "Procore sign-in didn't complete",
      message: "We couldn't finish signing you in to Procore. This is usually temporary. Go back to Claude and click Connect again.",
    });
  }

  // 6–7. Issue our own short-lived code and send the user back to Claude.
  const authCode = seal("code", {
    cid: tx.cid,
    redirect_uri: tx.redirect_uri,
    code_challenge: tx.code_challenge,
    procore: tokens,
    user,
    exp: nowSeconds() + CODE_TTL,
    jti: randomId(),
  });
  audit("oauth.signin", { user: user.email, procore_user_id: user.id });
  return back({ code: authCode });
}

// -------------------------------------------------------------------- token

function issueTokens(cid: string, user: ProcoreUser, procore: ProcoreTokens): Response {
  const now = nowSeconds();
  // Expire our access token a minute before Procore's so Claude refreshes first.
  const accessExp = Math.max(now + 60, Math.min(procore.expires_at - 60, now + ACCESS_MAX_TTL));
  const accessToken = seal("access", {
    cid,
    procore_token: procore.access_token,
    procore_expires_at: procore.expires_at,
    user,
    exp: accessExp,
  });
  const refreshToken = seal("refresh", {
    cid,
    procore_refresh_token: procore.refresh_token,
    user,
    exp: now + REFRESH_TTL,
    jti: randomId(),
  });
  return json(
    { access_token: accessToken, token_type: "Bearer", expires_in: accessExp - now, refresh_token: refreshToken },
    200,
    { "Cache-Control": "no-store", Pragma: "no-cache" },
  );
}

export async function token(req: Request): Promise<Response> {
  const params = await readParams(req);
  const grant = params.grant_type;

  if (grant === "authorization_code") {
    let code;
    try {
      code = unseal("code", params.code);
    } catch {
      return oauthError("invalid_grant", "Authorisation code is invalid or expired");
    }
    if (!params.client_id || !safeEqual(clientFingerprint(params.client_id), code.cid)) {
      return oauthError("invalid_grant", "client_id does not match");
    }
    if (!params.redirect_uri || params.redirect_uri !== code.redirect_uri) {
      return oauthError("invalid_grant", "redirect_uri does not match");
    }
    if (!params.code_verifier || !verifyPkce(params.code_verifier, code.code_challenge)) {
      return oauthError("invalid_grant", "PKCE verification failed");
    }
    if (!(await consumeOnce("code", code.jti, code.exp - nowSeconds() + 5))) {
      audit("oauth.code_replay", { user: code.user.email });
      return oauthError("invalid_grant", "Authorisation code has already been used");
    }
    audit("oauth.token.issued", { user: code.user.email });
    return issueTokens(code.cid, code.user, code.procore);
  }

  if (grant === "refresh_token") {
    let rt;
    try {
      rt = unseal("refresh", params.refresh_token);
    } catch {
      return oauthError("invalid_grant", "Refresh token is invalid or expired");
    }
    if (params.client_id && !safeEqual(clientFingerprint(params.client_id), rt.cid)) {
      return oauthError("invalid_grant", "client_id does not match");
    }
    if (await isRevoked(rt.user.email, rt.iat)) {
      audit("oauth.refresh.revoked", { user: rt.user.email });
      return oauthError("invalid_grant", "Access has been revoked");
    }

    let procore: ProcoreTokens;
    let user: ProcoreUser;
    try {
      procore = await refreshProcoreToken(rt.procore_refresh_token);
      // Re-check the person still exists in Procore and is still in an allowed domain.
      user = await fetchProcoreUser(procore.access_token);
    } catch (e) {
      if (e instanceof ProcoreAuthError && e.kind !== "upstream") {
        audit("oauth.refresh.denied", { user: rt.user.email, reason: e.kind });
        return oauthError("invalid_grant", e.kind === "forbidden_domain" ? "Account is no longer allowed" : "Procore session has ended");
      }
      audit("oauth.refresh.upstream_error", { user: rt.user.email });
      return oauthError("temporarily_unavailable", "Procore is unavailable, try again shortly", 503);
    }
    if (user.id !== rt.user.id) {
      return oauthError("invalid_grant", "Procore user changed");
    }
    // Optional hardening: each refresh token works once (Procore also rotates its own).
    if (!(await consumeOnce("refresh", rt.jti, rt.exp - nowSeconds() + 5))) {
      audit("oauth.refresh_replay", { user: rt.user.email });
      return oauthError("invalid_grant", "Refresh token has already been used");
    }
    audit("oauth.token.refreshed", { user: user.email });
    return issueTokens(rt.cid, user, procore);
  }

  return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}
