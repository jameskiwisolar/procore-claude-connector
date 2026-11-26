/**
 * Central configuration. Every value comes from environment variables and is
 * validated once, on first use (and at server start via instrumentation.ts).
 * A missing or malformed value throws with a clear message.
 */

type Env = Record<string, string | undefined>;

export interface Config {
  publicBaseUrl: string;
  procoreClientId: string;
  procoreClientSecret: string;
  procoreLoginBase: string;
  procoreApiBase: string;
  procoreWebBase: string;
  encryptionKey: Buffer;
  encryptionKeyPrevious: Buffer | null;
  allowedEmailDomains: string[];
  allowedCompanyIds: string[];
  enableDrafts: boolean;
  fullAccessUsers: string[];
  allowedRedirectUris: string[];
  allowedCimdHosts: string[];
  redisUrl: string | null;
  redisToken: string | null;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(`Configuration error: ${message}`);
    this.name = "ConfigError";
  }
}

function req(env: Env, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new ConfigError(`${name} is required but not set`);
  return v;
}

function opt(env: Env, name: string, fallback: string): string {
  const v = env[name]?.trim();
  return v ? v : fallback;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function baseUrl(name: string, value: string, allowHttpLocal = true): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be an absolute URL (got "${value}")`);
  }
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(allowHttpLocal && isLocal && u.protocol === "http:")) {
    throw new ConfigError(`${name} must use https:// (http:// is only allowed for localhost)`);
  }
  if (value.endsWith("/")) throw new ConfigError(`${name} must not end with a trailing slash`);
  if (u.search || u.hash) throw new ConfigError(`${name} must not contain a query string or fragment`);
  return value;
}

function hexKey(name: string, value: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new ConfigError(`${name} must be exactly 64 hex characters (32 bytes). Generate one with: openssl rand -hex 32`);
  }
  return Buffer.from(value, "hex");
}

export function loadConfig(env: Env = process.env): Config {
  const publicBaseUrl = baseUrl("PUBLIC_BASE_URL", req(env, "PUBLIC_BASE_URL"));
  const procoreLoginBase = baseUrl("PROCORE_LOGIN_BASE", opt(env, "PROCORE_LOGIN_BASE", "https://login.procore.com"));
  const procoreApiBase = baseUrl("PROCORE_API_BASE", opt(env, "PROCORE_API_BASE", "https://api.procore.com"));
  const procoreWebBase = baseUrl("PROCORE_WEB_BASE", opt(env, "PROCORE_WEB_BASE", "https://us02.procore.com"));

  const encryptionKey = hexKey("ENCRYPTION_KEY", req(env, "ENCRYPTION_KEY"));
  const prevRaw = env.ENCRYPTION_KEY_PREVIOUS?.trim();
  const encryptionKeyPrevious = prevRaw ? hexKey("ENCRYPTION_KEY_PREVIOUS", prevRaw) : null;

  const allowedEmailDomains = list(env.ALLOWED_EMAIL_DOMAINS).map((d) => d.toLowerCase().replace(/^@/, ""));
  for (const d of allowedEmailDomains) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw new ConfigError(`ALLOWED_EMAIL_DOMAINS contains an invalid domain "${d}"`);
  }

  const allowedCompanyIds = list(env.ALLOWED_COMPANY_IDS);
  for (const id of allowedCompanyIds) {
    if (!/^\d+$/.test(id)) throw new ConfigError(`ALLOWED_COMPANY_IDS must be numeric IDs (got "${id}")`);
  }

  const allowedRedirectUris = list(
    env.ALLOWED_REDIRECT_URIS ?? "https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback",
  );
  if (allowedRedirectUris.length === 0) throw new ConfigError("ALLOWED_REDIRECT_URIS must list at least one URI");
  for (const r of allowedRedirectUris) {
    let u: URL;
    try {
      u = new URL(r);
    } catch {
      throw new ConfigError(`ALLOWED_REDIRECT_URIS contains an invalid URL "${r}"`);
    }
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
      throw new ConfigError(`ALLOWED_REDIRECT_URIS entry "${r}" must be https:// (http:// only for localhost/127.0.0.1)`);
    }
    if (r.includes("*")) throw new ConfigError(`ALLOWED_REDIRECT_URIS entries must be exact URLs, wildcards are not allowed ("${r}")`);
  }

  const allowedCimdHosts = list(opt(env, "ALLOWED_CIMD_HOSTS", "claude.ai,claude.com")).map((h) => h.toLowerCase());

  return {
    publicBaseUrl,
    procoreClientId: req(env, "PROCORE_CLIENT_ID"),
    procoreClientSecret: req(env, "PROCORE_CLIENT_SECRET"),
    procoreLoginBase,
    procoreApiBase,
    procoreWebBase,
    encryptionKey,
    encryptionKeyPrevious,
    allowedEmailDomains,
    allowedCompanyIds,
    enableDrafts: env.ENABLE_DRAFTS?.trim().toLowerCase() === "true",
    fullAccessUsers: list(env.FULL_ACCESS_USERS).map((e) => e.toLowerCase()),
    allowedRedirectUris,
    allowedCimdHosts,
    redisUrl: env.UPSTASH_REDIS_REST_URL?.trim() || env.KV_REST_API_URL?.trim() || null,
    redisToken: env.UPSTASH_REDIS_REST_TOKEN?.trim() || env.KV_REST_API_TOKEN?.trim() || null,
  };
}

let cached: Config | null = null;

export function getConfig(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}

/** Test helper: forget the cached config so a changed process.env is re-read. */
export function resetConfigForTests(): void {
  cached = null;
}

export const ENDPOINTS = {
  mcp: "/mcp",
  protectedResource: "/.well-known/oauth-protected-resource",
  authServerMetadata: "/.well-known/oauth-authorization-server",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  register: "/oauth/register",
  procoreCallback: "/oauth/procore/callback",
} as const;
