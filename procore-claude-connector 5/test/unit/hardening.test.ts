import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resetConfigForTests } from "@/lib/config";
import { consumeOnce, isRevoked } from "@/lib/store";

describe("optional Redis hardening", () => {
  const seen = new Set<string>();
  const revoked = new Map<string, string>();
  let spy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.ENABLE_REDIS_HARDENING = "true";
    process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "t";
    resetConfigForTests();
    seen.clear();
    spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url: any, init?: any) => {
      const [cmd, key, val] = JSON.parse(init.body);
      let result: unknown = null;
      if (cmd === "SET" && init.body.includes('"NX"')) {
        result = seen.has(key) ? null : (seen.add(key), "OK");
      } else if (cmd === "GET") result = revoked.get(key) ?? null;
      else if (cmd === "SET") revoked.set(key, val);
      return new Response(JSON.stringify({ result }));
    });
  });
  afterEach(() => {
    spy.mockRestore();
    delete process.env.ENABLE_REDIS_HARDENING;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    resetConfigForTests();
  });

  it("codes are single-use", async () => {
    expect(await consumeOnce("code", "abc", 60)).toBe(true);
    expect(await consumeOnce("code", "abc", 60)).toBe(false);
    expect(await consumeOnce("refresh", "abc", 60)).toBe(true);
  });

  it("revocation rejects tokens issued before the revocation time", async () => {
    revoked.set("revoked:bob@kiwisolar.co.nz", "1000");
    expect(await isRevoked("Bob@kiwisolar.co.nz", 999)).toBe(true);
    expect(await isRevoked("bob@kiwisolar.co.nz", 1001)).toBe(false);
    expect(await isRevoked("amy@kiwisolar.co.nz", 1)).toBe(false);
  });

  it("is a no-op when the flag is off", async () => {
    process.env.ENABLE_REDIS_HARDENING = "false";
    expect(await consumeOnce("code", "x", 60)).toBe(true);
    expect(await consumeOnce("code", "x", 60)).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it("fails loudly if enabled without credentials", async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    resetConfigForTests();
    await expect(consumeOnce("code", "y", 60)).rejects.toThrow(/UPSTASH/);
  });
});
