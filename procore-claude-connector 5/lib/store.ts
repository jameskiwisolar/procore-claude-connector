/**
 * Optional hardening store (plan §4.8, phase 5).
 *
 * When ENABLE_REDIS_HARDENING=true and Upstash Redis REST credentials are set
 * (UPSTASH_REDIS_REST_URL/TOKEN, or the KV_REST_API_URL/TOKEN names the Vercel
 * Marketplace integration creates), we:
 *   - make authorisation codes single-use (record each code's jti),
 *   - make refresh tokens single-use (record each refresh token's jti),
 *   - honour a per-user revocation list ("revoked:<email>" = unix seconds; any
 *     token issued before that time is rejected).
 *
 * Without the flag every function here is a no-op and v1 stays fully stateless.
 * Uses the Upstash REST API over fetch, so no extra dependency is needed.
 */
import { getConfig } from "./config";

export function hardeningEnabled(): boolean {
  if (process.env.ENABLE_REDIS_HARDENING !== "true") return false;
  const cfg = getConfig();
  if (!cfg.redisUrl || !cfg.redisToken) {
    throw new Error("ENABLE_REDIS_HARDENING=true but UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set");
  }
  return true;
}

async function redis(command: (string | number)[]): Promise<unknown> {
  const cfg = getConfig();
  const res = await fetch(cfg.redisUrl!, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.redisToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`Redis error ${res.status}`);
  const body = (await res.json()) as { result?: unknown; error?: string };
  if (body.error) throw new Error(`Redis error: ${body.error}`);
  return body.result;
}

/**
 * Record a one-time ID. Returns true the first time, false if it was already used.
 * Always true when hardening is off.
 */
export async function consumeOnce(kind: "code" | "refresh", jti: string, ttlSeconds: number): Promise<boolean> {
  if (!hardeningEnabled()) return true;
  const result = await redis(["SET", `used:${kind}:${jti}`, "1", "NX", "EX", Math.max(1, ttlSeconds)]);
  return result === "OK";
}

/** True if the user's tokens issued at `issuedAt` have been revoked. */
export async function isRevoked(email: string, issuedAt: number): Promise<boolean> {
  if (!hardeningEnabled()) return false;
  const v = await redis(["GET", `revoked:${email.toLowerCase()}`]);
  if (v == null) return false;
  const since = Number(v);
  return Number.isFinite(since) && issuedAt <= since;
}

export async function revokeUser(email: string): Promise<void> {
  await redis(["SET", `revoked:${email.toLowerCase()}`, String(Math.floor(Date.now() / 1000))]);
}

export async function unrevokeUser(email: string): Promise<void> {
  await redis(["DEL", `revoked:${email.toLowerCase()}`]);
}
