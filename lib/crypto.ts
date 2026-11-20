/**
 * Stateless encrypted tokens (AES-256-GCM) and PKCE helpers.
 *
 * Token format: "v1." + base64url(iv[12] | ciphertext | tag[16])
 * Every payload carries `typ` and `iat`; all but `client` carry `exp` (seconds).
 * Use the typed seal/unseal helpers so one kind of token can never be accepted
 * as another.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { getConfig } from "./config";

export type TokenType = "client" | "tx" | "code" | "access" | "refresh";

export interface ProcoreUser {
  id: number;
  email: string;
  name: string;
}

interface Base {
  typ: TokenType;
  iat: number;
  exp?: number;
  jti?: string;
}

export interface ClientPayload extends Base {
  typ: "client";
  redirect_uris: string[];
  client_name?: string;
}

export interface TxPayload extends Base {
  typ: "tx";
  cid: string; // fingerprint of the OAuth client_id
  redirect_uri: string;
  state: string;
  code_challenge: string;
  exp: number;
}

export interface CodePayload extends Base {
  typ: "code";
  cid: string;
  redirect_uri: string;
  code_challenge: string;
  procore: { access_token: string; refresh_token: string; expires_at: number };
  user: ProcoreUser;
  exp: number;
  jti: string;
}

export interface AccessPayload extends Base {
  typ: "access";
  cid: string;
  procore_token: string;
  procore_expires_at: number;
  user: ProcoreUser;
  exp: number;
}

export interface RefreshPayload extends Base {
  typ: "refresh";
  cid: string;
  procore_refresh_token: string;
  user: ProcoreUser;
  exp: number;
  jti: string;
}

type PayloadFor<T extends TokenType> = T extends "client"
  ? ClientPayload
  : T extends "tx"
    ? TxPayload
    : T extends "code"
      ? CodePayload
      : T extends "access"
        ? AccessPayload
        : RefreshPayload;

export type SealInput<T extends TokenType> = Omit<PayloadFor<T>, "typ" | "iat">;

export class TokenError extends Error {
  constructor(
    message: string,
    readonly reason: "malformed" | "decrypt" | "expired" | "wrong_type",
  ) {
    super(message);
    this.name = "TokenError";
  }
}

const PREFIX = "v1.";
const AAD = Buffer.from("kiwisolar-procore-mcp/v1");

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function encrypt(key: Buffer, plaintext: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + b64url(Buffer.concat([iv, ct, tag]));
}

function decrypt(key: Buffer, raw: Buffer): Buffer | null {
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  try {
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(AAD);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  } catch {
    return null;
  }
}

export function seal<T extends TokenType>(typ: T, payload: SealInput<T>): string {
  const full = { ...payload, typ, iat: nowSeconds() };
  return encrypt(getConfig().encryptionKey, Buffer.from(JSON.stringify(full), "utf8"));
}

export function unseal<T extends TokenType>(typ: T, token: unknown): PayloadFor<T> {
  if (typeof token !== "string" || !token.startsWith(PREFIX) || token.length > 16_384) {
    throw new TokenError("Token is malformed", "malformed");
  }
  const body = token.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) throw new TokenError("Token is malformed", "malformed");
  const raw = Buffer.from(body, "base64url");
  if (raw.length < 12 + 16 + 2) throw new TokenError("Token is malformed", "malformed");

  const cfg = getConfig();
  let plain = decrypt(cfg.encryptionKey, raw);
  if (!plain && cfg.encryptionKeyPrevious) plain = decrypt(cfg.encryptionKeyPrevious, raw);
  if (!plain) throw new TokenError("Token could not be decrypted", "decrypt");

  let payload: Base;
  try {
    payload = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new TokenError("Token payload is malformed", "malformed");
  }
  if (!payload || typeof payload !== "object") throw new TokenError("Token payload is malformed", "malformed");
  if (payload.typ !== typ) throw new TokenError(`Expected a ${typ} token`, "wrong_type");
  if (typ !== "client") {
    if (typeof payload.exp !== "number") throw new TokenError("Token has no expiry", "malformed");
    if (payload.exp <= nowSeconds()) throw new TokenError("Token has expired", "expired");
  }
  return payload as PayloadFor<T>;
}

/** Short, stable fingerprint of a client_id, so we don't nest whole client IDs inside every token. */
export function clientFingerprint(clientId: string): string {
  return b64url(createHash("sha256").update(clientId, "utf8").digest()).slice(0, 22);
}

export function randomId(bytes = 16): string {
  return b64url(randomBytes(bytes));
}

/** Constant-time string comparison (hashes first so lengths don't leak). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** RFC 7636 S256: base64url(sha256(code_verifier)) === code_challenge */
export function verifyPkce(codeVerifier: string, codeChallenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(codeVerifier)) return false;
  const computed = b64url(createHash("sha256").update(codeVerifier, "ascii").digest());
  return safeEqual(computed, codeChallenge);
}

export function isValidCodeChallenge(c: unknown): c is string {
  return typeof c === "string" && /^[A-Za-z0-9_-]{43}$/.test(c);
}
