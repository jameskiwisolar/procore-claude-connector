import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { postDraft, DRAFT_ENDPOINTS } from "@/lib/procore-drafts";
import { resetConfigForTests } from "@/lib/config";
import type { Session } from "@/lib/procore";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const session: Session = { user: { id: 1, email: "a@kiwisolar.co.nz", name: "A" }, procoreToken: "t", reauthRequired: false };

describe("draft write guard", () => {
  beforeEach(() => {
    process.env.ENABLE_DRAFTS = "true";
    resetConfigForTests();
  });
  afterEach(() => {
    delete process.env.ENABLE_DRAFTS;
    resetConfigForTests();
  });

  it("refuses any path that isn't an allowed draft endpoint", async () => {
    await expect(postDraft(session, "rfi", "/rest/v1.0/projects/1/rfis/2/replies", "598134325732609", {})).rejects.toThrow(/Refusing to write/);
    await expect(postDraft(session, "rfi", "/rest/v1.0/projects/1/submittals", "598134325732609", {})).rejects.toThrow(/Refusing to write/);
    await expect(postDraft(session, "subcontract", "/rest/v1.0/work_order_contracts/5", "598134325732609", {})).rejects.toThrow(/Refusing to write/);
  });

  it("refuses when drafts are switched off", async () => {
    process.env.ENABLE_DRAFTS = "false";
    resetConfigForTests();
    await expect(postDraft(session, "rfi", "/rest/v1.0/projects/1/rfis", "598134325732609", {})).rejects.toThrow(/switched off/);
  });

  it("only creates — there are no update or delete endpoints in the allowlist", () => {
    expect(Object.keys(DRAFT_ENDPOINTS).sort()).toEqual(
      ["direct_cost", "pco_line_item", "potential_change_order", "purchase_order", "purchase_order_line_item", "rfi", "subcontract", "subcontract_line_item"].sort(),
    );
  });

  it("no other code in lib/ or app/ makes non-GET requests", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(f)) files.push(p);
      }
    };
    walk("lib");
    walk("app");
    expect(files.length).toBeGreaterThan(20); // the scan really ran
    const writers = files.filter((f) => /method:\s*"(POST|PUT|PATCH|DELETE)"/.test(readFileSync(f, "utf8")));
    expect(writers.length).toBeGreaterThanOrEqual(3); // and really finds writes
    const offenders = files.filter((f) => {
      const src = readFileSync(f, "utf8");
      if (!/method:\s*"(POST|PUT|PATCH|DELETE)"/.test(src)) return false;
      // Allowed: Procore OAuth token exchange, the optional Redis store, the draft module and the full-access write module.
      return !["lib/procore-oauth.ts", "lib/store.ts", "lib/procore-drafts.ts", "lib/procore-write.ts"].some((ok) => f.endsWith(ok));
    });
    expect(offenders).toEqual([]);
  });
});

describe("full-access write guard", () => {
  it("never contains a DELETE and refuses delete-like paths", async () => {
    const src = readFileSync("lib/procore-write.ts", "utf8");
    expect(src).not.toMatch(/method:\s*"DELETE"/);
    const { WRITE_ENDPOINTS, DELETE_LIKE, matchWriteEndpoint } = await import("@/lib/procore-write");
    expect(WRITE_ENDPOINTS.length).toBeGreaterThan(500);
    for (const e of WRITE_ENDPOINTS) {
      expect(["POST", "PATCH", "PUT"]).toContain(e.m);
      expect(DELETE_LIKE.test(e.p), e.p).toBe(false);
    }
    expect(matchWriteEndpoint("PATCH", "/rest/v1.0/projects/1/rfis/2")?.s).toBe("Update RFI");
    expect(matchWriteEndpoint("PATCH", "/rest/v1.0/projects/1/rfis/2/recycle")).toBeUndefined();
  });
});
