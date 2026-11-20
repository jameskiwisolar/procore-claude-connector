/**
 * Build lib/procore-catalog.json — every read-only (GET) endpoint in Procore's
 * REST API — from Procore's OpenAPI document.
 *
 *   npm run build-catalog -- /path/to/rest_v1_OAS_all.json
 *
 * Get the OpenAPI JSON from developers.procore.com (REST API → download the
 * OpenAPI spec). Re-run whenever Procore publishes new endpoints.
 * Endpoints whose sunset date has passed are left out; deprecated ones are flagged.
 */
import { readFileSync, writeFileSync } from "node:fs";

type Param = { name?: string; in?: string; required?: boolean; description?: string };
type Op = { summary?: string; description?: string; tags?: string[]; parameters?: Param[]; deprecated?: boolean; "x-sunset"?: string };

export interface CatalogEntry {
  p: string; // path template
  s: string; // summary
  a: string; // area (Procore tag, e.g. "Project Management/RFI/RFIs")
  r?: string[]; // required query params
  o?: string[]; // optional query params (names)
  pg?: 1; // supports page/per_page
  d?: string; // deprecated (sunset date if known)
}

const PATH_RE = /^\/rest\/v[12]\.\d+\//;
const NOISE = new Set(["page", "per_page", "Procore-Company-Id"]);

function main() {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: npm run build-catalog -- /path/to/procore-openapi.json");
    process.exit(2);
  }
  const spec = JSON.parse(readFileSync(file, "utf8")) as { info?: { version?: string }; paths: Record<string, Record<string, unknown>> };
  const today = new Date().toISOString().slice(0, 10);
  const out: CatalogEntry[] = [];
  let sunset = 0;

  for (const [path, item] of Object.entries(spec.paths)) {
    const op = item.get as Op | undefined;
    if (!op || !PATH_RE.test(path)) continue;
    const sun = op["x-sunset"]?.slice(0, 10);
    if (sun && sun < today) {
      sunset++;
      continue;
    }
    const params = [...((item.parameters as Param[]) ?? []), ...(op.parameters ?? [])].filter((x) => x && x.in === "query" && x.name);
    const required = [...new Set(params.filter((x) => x.required).map((x) => x.name!))].filter((n) => !NOISE.has(n));
    const optional = [...new Set(params.filter((x) => !x.required).map((x) => x.name!))].filter((n) => !NOISE.has(n));
    const e: CatalogEntry = {
      p: path,
      s: (op.summary ?? "").trim().slice(0, 140),
      a: op.tags?.[0] ?? "Other",
    };
    if (required.length) e.r = required;
    if (optional.length) e.o = optional.slice(0, 30);
    if (params.some((x) => x.name === "page")) e.pg = 1;
    if (op.deprecated || sun) e.d = sun ?? "yes";
    out.push(e);
  }
  out.sort((a, b) => a.a.localeCompare(b.a) || a.p.localeCompare(b.p));
  const doc = { source: `Procore REST OpenAPI ${spec.info?.version ?? ""}`.trim(), generated: today, count: out.length, endpoints: out };
  writeFileSync(new URL("../lib/procore-catalog.json", import.meta.url), JSON.stringify(doc) + "\n");
  console.log(`Wrote ${out.length} GET endpoints (${sunset} already sunset, skipped).`);
}

main();
