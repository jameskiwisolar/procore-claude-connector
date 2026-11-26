/**
 * Redirect URI matching.
 *
 * Exact string match, with one RFC 8252 §7.3 exception: for loopback
 * redirects (http://localhost, http://127.0.0.1, http://[::1]) the port is
 * ignored, because native clients such as Claude Code pick a random port.
 * Scheme, host, path and query must still match exactly. There is no prefix
 * or wildcard matching.
 */
import { getConfig } from "./config";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  let a: URL, b: URL;
  try {
    a = new URL(registered);
    b = new URL(requested);
  } catch {
    return false;
  }
  if (a.protocol !== "http:" || b.protocol !== "http:") return false;
  if (!LOOPBACK.has(a.hostname) || a.hostname !== b.hostname) return false;
  if (a.username || a.password || b.username || b.password || b.hash) return false;
  return a.pathname === b.pathname && a.search === b.search;
}

export function isAllowedRedirectUri(uri: string, allowlist: string[] = getConfig().allowedRedirectUris): boolean {
  return allowlist.some((allowed) => redirectMatches(allowed, uri));
}
