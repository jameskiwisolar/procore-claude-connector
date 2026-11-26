/**
 * Resolve an OAuth client_id to its registered redirect URIs.
 *
 * Two kinds of client_id are accepted:
 *  1. Dynamic Client Registration (RFC 7591): the client_id is a sealed
 *     `client` token we issued from /oauth/register (stateless).
 *  2. Client ID Metadata Documents (CIMD): the client_id is an https:// URL on
 *     an allowed host (default claude.ai / claude.com). We fetch it, check that
 *     its `client_id` equals the URL, and use its `redirect_uris`.
 *
 * Either way every redirect URI must also be on ALLOWED_REDIRECT_URIS.
 */
import { getConfig } from "./config";
import { unseal } from "./crypto";
import { isAllowedRedirectUri, redirectMatches } from "./redirects";

export interface ResolvedClient {
  clientId: string;
  kind: "dcr" | "cimd";
  redirectUris: string[];
  clientName?: string;
}

export class ClientError extends Error {}

const cimdCache = new Map<string, { at: number; client: ResolvedClient }>();
const CIMD_TTL_MS = 5 * 60 * 1000;

export function isCimdClientId(clientId: string): boolean {
  return clientId.startsWith("https://");
}

async function fetchCimd(clientId: string): Promise<ResolvedClient> {
  const cached = cimdCache.get(clientId);
  if (cached && Date.now() - cached.at < CIMD_TTL_MS) return cached.client;

  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new ClientError("client_id is not a valid URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port) {
    throw new ClientError("client_id URL is not acceptable");
  }
  const host = url.hostname.toLowerCase();
  if (!getConfig().allowedCimdHosts.includes(host)) {
    throw new ClientError(`client metadata host "${host}" is not on the allowlist`);
  }

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new ClientError("could not fetch the client metadata document");
  }
  if (!res.ok) throw new ClientError(`client metadata document returned HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 64_000) throw new ClientError("client metadata document is too large");
  let doc: { client_id?: unknown; redirect_uris?: unknown; client_name?: unknown };
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ClientError("client metadata document is not JSON");
  }
  if (doc.client_id !== clientId) throw new ClientError("client metadata client_id does not match its URL");
  if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.every((r) => typeof r === "string")) {
    throw new ClientError("client metadata has no redirect_uris");
  }
  const client: ResolvedClient = {
    clientId,
    kind: "cimd",
    redirectUris: doc.redirect_uris as string[],
    clientName: typeof doc.client_name === "string" ? doc.client_name : undefined,
  };
  cimdCache.set(clientId, { at: Date.now(), client });
  return client;
}

export async function resolveClient(clientId: unknown): Promise<ResolvedClient> {
  if (typeof clientId !== "string" || !clientId) throw new ClientError("client_id is missing");
  if (isCimdClientId(clientId)) return fetchCimd(clientId);
  try {
    const p = unseal("client", clientId);
    return { clientId, kind: "dcr", redirectUris: p.redirect_uris, clientName: p.client_name };
  } catch {
    throw new ClientError("client_id is not recognised. Remove and re-add the connector in Claude.");
  }
}

/** The redirect URI must be registered for this client AND on our allowlist. */
export function clientAllowsRedirect(client: ResolvedClient, redirectUri: unknown): redirectUri is string {
  if (typeof redirectUri !== "string" || !redirectUri) return false;
  const registered =
    client.kind === "dcr"
      ? client.redirectUris.includes(redirectUri)
      : client.redirectUris.some((r) => redirectMatches(r, redirectUri));
  return registered && isAllowedRedirectUri(redirectUri);
}

export function clearCimdCacheForTests(): void {
  cimdCache.clear();
}
