/**
 * Build, from Procore's OpenAPI document:
 *  - lib/procore-catalog.json        every read (GET) endpoint
 *  - lib/procore-write-catalog.json  every create/update (POST/PATCH/PUT) endpoint,
 *    EXCLUDING deletes and delete-like actions (recycle, destroy, remove, trash…),
 *    with a compact summary of each request body. Used only for full-access users.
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
  buildWriteCatalog(spec as unknown as Spec, today);
  const doc = { source: `Procore REST OpenAPI ${spec.info?.version ?? ""}`.trim(), generated: today, count: out.length, endpoints: out };
  writeFileSync(new URL("../lib/procore-catalog.json", import.meta.url), JSON.stringify(doc) + "\n");
  console.log(`Wrote ${out.length} GET endpoints (${sunset} already sunset, skipped).`);
}

// ------------------------------------------------------------------ writes

type Schema = { $ref?: string; type?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; allOf?: Schema[]; enum?: unknown[] };
type Spec = { paths: Record<string, Record<string, Op & { requestBody?: { content?: Record<string, { schema?: Schema }> } }>>; components?: { schemas?: Record<string, Schema> } };

export interface WriteEntry {
  m: "POST" | "PATCH" | "PUT";
  p: string;
  s: string;
  a: string;
  r?: string[]; // required query params
  b?: string; // body fields summary, e.g. "rfi{*subject, draft, *question{*body}}"
  d?: string;
}

/** Anything that deletes, even softly, is never exposed. */
export const DELETE_LIKE = /(^|[/_])(recycle|recycle_bin|destroy|bulk_destroy|delete|bulk_delete|remove|trash|purge|discard|erase)([/_]|$)/i;
const DELETE_WORDS = /\b(delete|destroy|recycle|remove|trash|purge|discard|erase)\b/i;

function summariseBody(spec: Spec, schema: Schema | undefined, depth = 0): string {
  const comps = spec.components?.schemas ?? {};
  const res = (s: Schema | undefined, d = 0): Schema | undefined => (s?.$ref && d < 8 ? res(comps[s.$ref.split("/").pop()!], d + 1) : s);
  const s = res(schema);
  if (!s || depth > 2) return "";
  const props: Record<string, Schema> = { ...(s.properties ?? {}) };
  for (const sub of s.allOf ?? []) Object.assign(props, res(sub)?.properties ?? {});
  const req = new Set(s.required ?? []);
  const parts: string[] = [];
  for (const [k, v0] of Object.entries(props)) {
    if (/^custom_field_%|^origin_(id|data|code)$/.test(k)) continue;
    const v = res(v0);
    let label = (req.has(k) ? "*" : "") + k;
    if (v?.type === "object" && v.properties) {
      const inner = summariseBody(spec, v, depth + 1);
      if (inner) label += `{${inner}}`;
    } else if (v?.type === "array") {
      const it = res(v.items);
      label += it?.type === "object" && it.properties ? `[{${summariseBody(spec, it, depth + 1)}}]` : "[]";
    } else if (v?.enum && v.enum.length <= 8) {
      label += `(${v.enum.join("|")})`;
    }
    parts.push(label);
  }
  return parts.join(", ");
}

function buildWriteCatalog(spec: Spec, today: string) {
  const out: WriteEntry[] = [];
  let skipped = 0;
  for (const [path, item] of Object.entries(spec.paths)) {
    if (!PATH_RE.test(path)) continue;
    for (const method of ["post", "patch", "put"] as const) {
      const op = item[method];
      if (!op) continue;
      const sun = op["x-sunset"]?.slice(0, 10);
      if ((sun && sun < today) || DELETE_LIKE.test(path) || DELETE_WORDS.test(op.summary ?? "")) {
        skipped++;
        continue;
      }
      const params = [...((item.parameters as unknown as Param[]) ?? []), ...(op.parameters ?? [])].filter((x) => x && x.in === "query" && x.name);
      const required = [...new Set(params.filter((x) => x.required).map((x) => x.name!))].filter((n) => !NOISE.has(n));
      const content = op.requestBody?.content ?? {};
      const schema = (content["application/json"] ?? Object.values(content)[0])?.schema;
      const e: WriteEntry = { m: method.toUpperCase() as WriteEntry["m"], p: path, s: (op.summary ?? "").trim().slice(0, 140), a: op.tags?.[0] ?? "Other" };
      if (required.length) e.r = required;
      const b = summariseBody(spec, schema).slice(0, 900);
      if (b) e.b = b;
      if (op.deprecated || sun) e.d = sun ?? "yes";
      out.push(e);
    }
  }
  out.sort((a, b) => a.a.localeCompare(b.a) || a.p.localeCompare(b.p) || a.m.localeCompare(b.m));
  writeFileSync(
    new URL("../lib/procore-write-catalog.json", import.meta.url),
    JSON.stringify({ generated: today, count: out.length, endpoints: out }) + "\n",
  );
  console.log(`Wrote ${out.length} create/update endpoints (${skipped} delete-like or sunset, skipped).`);
}

main();
