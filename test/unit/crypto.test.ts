import { describe, it, expect, beforeEach } from "vitest";
import { seal, unseal, TokenError, verifyPkce, safeEqual, clientFingerprint } from "@/lib/crypto";
import { resetConfigForTests, loadConfig, ConfigError } from "@/lib/config";
import { pkce } from "../helpers";

const user = { id: 1, email: "a@kiwisolar.co.nz", name: "A" };
const access = (exp: number) => ({ cid: "c", procore_token: "p", procore_expires_at: exp, user, exp });

describe("seal / unseal", () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = "a".repeat(64);
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    resetConfigForTests();
  });

  it("round-trips a payload with typ and iat", () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    const t = seal("access", access(exp));
    expect(t.startsWith("v1.")).toBe(true);
    const p = unseal("access", t);
    expect(p.typ).toBe("access");
    expect(p.procore_token).toBe("p");
    expect(typeof p.iat).toBe("number");
  });

  it("does not leak plaintext", () => {
    const t = seal("access", access(Math.floor(Date.now() / 1000) + 60));
    expect(Buffer.from(t.slice(3), "base64url").toString("latin1")).not.toContain("kiwisolar");
  });

  it("rejects tampered tokens", () => {
    const t = seal("access", access(Math.floor(Date.now() / 1000) + 60));
    const raw = Buffer.from(t.slice(3), "base64url");
    raw[20] ^= 1;
    expect(() => unseal("access", "v1." + raw.toString("base64url"))).toThrow(TokenError);
  });

  it("rejects malformed input", () => {
    for (const bad of [undefined, "", "v2.abc", "v1.", "v1.!!!", "v1.AAAA", 42]) {
      expect(() => unseal("access", bad)).toThrow(TokenError);
    }
  });

  it("rejects expired tokens", () => {
    const t = seal("access", access(Math.floor(Date.now() / 1000) - 1));
    expect(() => unseal("access", t)).toThrow(/expired/);
  });

  it("rejects the wrong type (refresh used as access, etc.)", () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    const r = seal("refresh", { cid: "c", procore_refresh_token: "r", user, exp, jti: "j" });
    expect(() => unseal("access", r)).toThrow(/Expected a access/);
    const c = seal("client", { redirect_uris: ["https://x"] });
    expect(() => unseal("code", c)).toThrow(TokenError);
  });

  it("client tokens don't need exp", () => {
    const c = seal("client", { redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    expect(unseal("client", c).redirect_uris).toHaveLength(1);
  });

  it("supports key rotation via ENCRYPTION_KEY_PREVIOUS", () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    const old = seal("access", access(exp));
    process.env.ENCRYPTION_KEY = "b".repeat(64);
    process.env.ENCRYPTION_KEY_PREVIOUS = "a".repeat(64);
    resetConfigForTests();
    expect(unseal("access", old).procore_token).toBe("p");
    // new tokens use the new key
    const fresh = seal("access", access(exp));
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    resetConfigForTests();
    expect(unseal("access", fresh).procore_token).toBe("p");
    expect(() => unseal("access", old)).toThrow(/decrypt/);
  });
});

describe("PKCE", () => {
  it("verifies S256", () => {
    const { verifier, challenge } = pkce();
    expect(verifyPkce(verifier, challenge)).toBe(true);
    expect(verifyPkce(verifier + "x", challenge)).toBe(false);
  });
  it("rejects short or invalid verifiers", () => {
    expect(verifyPkce("short", "x")).toBe(false);
    expect(verifyPkce("a".repeat(43) + " ", "x")).toBe(false);
  });
  it("RFC 7636 appendix B vector", () => {
    expect(verifyPkce("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe(true);
  });
});

describe("helpers", () => {
  it("safeEqual", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
  it("clientFingerprint is stable and short", () => {
    expect(clientFingerprint("x")).toBe(clientFingerprint("x"));
    expect(clientFingerprint("x")).not.toBe(clientFingerprint("y"));
    expect(clientFingerprint("x").length).toBe(22);
  });
});

describe("config validation", () => {
  const base = {
    PUBLIC_BASE_URL: "https://procore-mcp.kiwisolar.co.nz",
    PROCORE_CLIENT_ID: "id",
    PROCORE_CLIENT_SECRET: "secret",
    ENCRYPTION_KEY: "f".repeat(64),
  };
  it("accepts a minimal valid config with defaults", () => {
    const c = loadConfig(base);
    expect(c.procoreApiBase).toBe("https://api.procore.com");
    expect(c.allowedRedirectUris).toContain("https://claude.ai/api/mcp/auth_callback");
  });
  it("fails loudly on missing or malformed values", () => {
    expect(() => loadConfig({ ...base, PROCORE_CLIENT_SECRET: "" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, ENCRYPTION_KEY: "abc" })).toThrow(/64 hex/);
    expect(() => loadConfig({ ...base, PUBLIC_BASE_URL: "https://x.nz/" })).toThrow(/trailing slash/);
    expect(() => loadConfig({ ...base, PUBLIC_BASE_URL: "http://x.nz" })).toThrow(/https/);
    expect(() => loadConfig({ ...base, ALLOWED_COMPANY_IDS: "abc" })).toThrow(/numeric/);
    expect(() => loadConfig({ ...base, ALLOWED_REDIRECT_URIS: "https://*.claude.ai/cb" })).toThrow(/wildcards/);
    expect(() => loadConfig({ ...base, ALLOWED_REDIRECT_URIS: "http://evil.com/cb" })).toThrow(/https/);
  });
});
