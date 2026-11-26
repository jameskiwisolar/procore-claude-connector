import { describe, it, expect } from "vitest";
import { ENDPOINTS, searchCatalog } from "@/lib/tools/catalog";
import { validateApiPath } from "@/lib/tools/raw";

const top = (q: string, n = 5) => (searchCatalog(q, undefined, n).results ?? []).map((r) => r.path);

describe("Procore API catalogue", () => {
  it("covers ~1,000 GET endpoints", () => {
    expect(ENDPOINTS.length).toBeGreaterThan(900);
  });

  it("every catalogued path passes procore_api_get's validator once IDs are filled in", () => {
    for (const e of ENDPOINTS) {
      const filled = e.p.replace(/\{[^}]+\}/g, "123");
      expect(() => validateApiPath(filled), e.p).not.toThrow();
    }
  });

  it("finds the common things people ask for", () => {
    const cases: [string, RegExp][] = [
      ["change events", /change_events$/],
      ["prime contract", /prime_contract/],
      ["owner invoices", /(requisition|payment_application|invoice)/],
      ["punch items", /punch_items$/],
      ["observations", /observations\/items$/],
      ["incidents", /incidents$/],
      ["inspections checklists", /checklist/],
      ["meetings", /meetings$/],
      ["drawings", /drawing/],
      ["specifications", /specification/],
      ["photos", /image/],
      ["timesheets", /timesheet/],
      ["schedule tasks", /(schedule|task)/],
      ["direct costs", /direct_cost/],
      ["subcontracts", /work_order_contracts$/],
      ["variations", /change_order/],
      ["snags", /punch/],
    ];
    for (const [q, re] of cases) {
      const hits = top(q, 8);
      expect(hits.some((p) => re.test(p)), `${q} → ${hits.join(", ")}`).toBe(true);
    }
  });

  it("with no query lists areas", () => {
    const r = searchCatalog(undefined, undefined, 10);
    expect(r.areas!.length).toBeGreaterThan(20);
  });

  it("area filter narrows", () => {
    const r = searchCatalog("list", "Quality & Safety", 50);
    expect(r.results!.every((x) => x.area.startsWith("Quality & Safety"))).toBe(true);
  });

  it("rejects unfilled placeholders", () => {
    expect(() => validateApiPath("/rest/v1.0/projects/{project_id}/rfis")).toThrow(/placeholders/);
  });
});
