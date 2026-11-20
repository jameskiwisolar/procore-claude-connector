import { describe, it, expect } from "vitest";
import { redirectMatches, isAllowedRedirectUri } from "@/lib/redirects";
import { emailDomainAllowed, companyAllowed } from "@/lib/access";
import { validateApiPath } from "@/lib/tools/raw";

const ALLOW = ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback", "http://127.0.0.1/callback"];

describe("redirect allowlist", () => {
  it("exact match", () => {
    expect(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback", ALLOW)).toBe(true);
  });
  it("no prefix, suffix, case or wildcard tricks", () => {
    for (const bad of [
      "https://claude.ai/api/mcp/auth_callback/extra",
      "https://claude.ai/api/mcp/auth_callback?x=1",
      "https://claude.ai.evil.com/api/mcp/auth_callback",
      "https://CLAUDE.ai/api/mcp/auth_callbacK",
      "http://claude.ai/api/mcp/auth_callback",
      "https://evil.com/api/mcp/auth_callback",
    ]) {
      expect(isAllowedRedirectUri(bad, ALLOW), bad).toBe(false);
    }
  });
  it("loopback redirects ignore the port only (RFC 8252)", () => {
    expect(isAllowedRedirectUri("http://localhost:3118/callback", ALLOW)).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:50123/callback", ALLOW)).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:3118/other", ALLOW)).toBe(false);
    expect(isAllowedRedirectUri("http://127.0.0.1:1/callback", ["http://localhost/callback"])).toBe(false);
    expect(redirectMatches("https://claude.ai/cb", "https://claude.ai:444/cb")).toBe(false);
  });
});

describe("domain allowlist", () => {
  const d = ["kiwisolar.co.nz"];
  it("allows the domain, case-insensitively", () => {
    expect(emailDomainAllowed("james@kiwisolar.co.nz", d)).toBe(true);
    expect(emailDomainAllowed("James@KiwiSolar.co.nz", d)).toBe(true);
  });
  it("rejects lookalikes and junk", () => {
    for (const bad of ["x@evil.co.nz", "x@kiwisolar.co.nz.evil.com", "x@sub.kiwisolar.co.nz", "kiwisolar.co.nz", "", null, "x@evil.com@kiwisolar.co.nz.x"]) {
      expect(emailDomainAllowed(bad, d), String(bad)).toBe(false);
    }
  });
  it("empty list = no restriction", () => {
    expect(emailDomainAllowed("x@anything.com", [])).toBe(true);
  });
});

describe("company allowlist", () => {
  it("works", () => {
    expect(companyAllowed("598134325732609", ["598134325732609"])).toBe(true);
    expect(companyAllowed(598134325732609, ["598134325732609"])).toBe(true);
    expect(companyAllowed("1", ["598134325732609"])).toBe(false);
    expect(companyAllowed("1", [])).toBe(true);
  });
});

describe("procore_api_get path validation", () => {
  it("accepts REST paths", () => {
    expect(validateApiPath("/rest/v1.0/projects/1/punch_items")).toBe("/rest/v1.0/projects/1/punch_items");
    expect(validateApiPath("/rest/v2.0/companies/1/projects")).toBeTruthy();
  });
  it("rejects anything else", () => {
    for (const bad of [
      "https://api.procore.com/rest/v1.0/me",
      "//evil.com/rest/v1.0/me",
      "/rest/v1.0/../oauth/token",
      "/rest/v1.0/me?x=1",
      "/oauth/token",
      "/rest/v3.0/x",
      "/rest/v1.0/%2e%2e/x",
      "/rest/v1.0//x",
      "rest/v1.0/me",
      "/rest/v1.0/me\\x",
    ]) {
      expect(() => validateApiPath(bad), bad).toThrow();
    }
  });
});
