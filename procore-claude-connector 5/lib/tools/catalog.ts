/**
 * procore_search_api: lets Claude discover any of Procore's ~1,000 read-only
 * endpoints (lib/procore-catalog.json, generated from Procore's OpenAPI spec by
 * scripts/build-catalog.ts) and then call it with procore_api_get.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import catalogJson from "../procore-catalog.json";
import { defineTool } from "./define";

export interface CatalogEntry {
  p: string;
  s: string;
  a: string;
  r?: string[];
  o?: string[];
  pg?: 1;
  d?: string;
}

const catalog = catalogJson as { source: string; generated: string; count: number; endpoints: CatalogEntry[] };
export const ENDPOINTS: CatalogEntry[] = catalog.endpoints;

/** Construction words people use → words that appear in Procore's paths/summaries. */
const SYNONYMS: Record<string, string[]> = {
  subcontract: ["work_order", "work order", "commitment"],
  subcontracts: ["work_order", "work order", "commitment"],
  subbie: ["vendor", "work_order"],
  po: ["purchase_order", "purchase order"],
  pos: ["purchase_order", "purchase order"],
  invoice: ["requisition", "payment application", "invoice"],
  invoices: ["requisition", "payment application", "invoice"],
  claim: ["requisition", "payment application"],
  claims: ["requisition", "payment application"],
  payapp: ["payment application", "requisition"],
  variation: ["change order", "change event"],
  variations: ["change order", "change event"],
  vo: ["change order"],
  retention: ["retainage", "retention"],
  defect: ["punch", "observation"],
  defects: ["punch", "observation"],
  snag: ["punch"],
  snags: ["punch"],
  programme: ["schedule", "task"],
  program: ["schedule", "task"],
  diary: ["daily log", "log"],
  labour: ["manpower", "timecard", "timesheet"],
  labor: ["manpower", "timecard", "timesheet"],
  hours: ["timecard", "timesheet", "manpower"],
  safety: ["incident", "observation", "safety"],
  minutes: ["meeting"],
  photo: ["image"],
  photos: ["image"],
  subcontractor: ["vendor"],
  subcontractors: ["vendor"],
  supplier: ["vendor"],
  suppliers: ["vendor"],
  client: ["prime contract", "owner"],
  head: ["prime contract"],
  cost: ["budget", "cost code", "direct cost"],
  costs: ["budget", "cost code", "direct cost"],
};

function norm(s: string): string {
  return s.toLowerCase().replace(/[_/{}\-.]+/g, " ");
}

export function tokens(q: string): string[] {
  return norm(q)
    .split(/\s+/)
    .filter((t) => t.length > 1 && !["the", "and", "for", "list", "show", "get", "all", "of", "on", "a", "an", "in", "to", "my"].includes(t));
}

function singular(t: string): string {
  return t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t;
}

export function scoreEntry(e: CatalogEntry, terms: string[]): number {
  const summary = norm(e.s);
  const area = norm(e.a);
  const path = norm(e.p);
  let score = 0;
  let matched = 0;
  for (const raw of terms) {
    const variants = [raw, singular(raw), ...(SYNONYMS[raw] ?? []).map(norm)];
    let best = 0;
    for (const v of variants) {
      if (!v) continue;
      let s = 0;
      if (summary.includes(v)) s += 3;
      if (area.includes(v)) s += 2;
      if (path.includes(v)) s += 2;
      best = Math.max(best, s);
    }
    if (best) matched++;
    score += best;
  }
  if (!matched) return 0;
  score *= matched / terms.length; // reward matching every word
  if (/^list\b/i.test(e.s)) score += 0.5; // lists are the usual starting point
  if (!/\{id\}$/.test(e.p)) score += 0.25;
  if (e.d) score -= 2;
  return score;
}

export function describeEntry(e: CatalogEntry) {
  const pathParams = [...e.p.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  return {
    path: e.p,
    summary: e.s,
    area: e.a,
    path_params: pathParams.length ? pathParams : undefined,
    required_query: e.r,
    optional_query: e.o,
    paginated: e.pg ? true : undefined,
    deprecated: e.d,
  };
}

export function searchCatalog(query: string | undefined, area: string | undefined, limit: number) {
  let pool = ENDPOINTS;
  if (area) {
    const a = area.toLowerCase();
    pool = pool.filter((e) => e.a.toLowerCase().includes(a));
  }
  if (!query) {
    if (area) return { total: pool.length, results: pool.slice(0, limit).map(describeEntry) };
    // No query or area: summarise the areas so Claude can drill in.
    const areas = new Map<string, number>();
    for (const e of ENDPOINTS) {
      const key = e.a.split("/").slice(0, 2).join("/");
      areas.set(key, (areas.get(key) ?? 0) + 1);
    }
    return { total: ENDPOINTS.length, areas: [...areas.entries()].map(([name, endpoints]) => ({ name, endpoints })) };
  }
  const terms = tokens(query);
  if (!terms.length) return { total: 0, results: [] };
  const ranked = pool
    .map((e) => ({ e, s: scoreEntry(e, terms) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.e.p.length - b.e.p.length);
  return { total: ranked.length, results: ranked.slice(0, limit).map((x) => describeEntry(x.e)) };
}

export function registerCatalogTool(server: McpServer) {
  defineTool(
    server,
    "procore_search_api",
    {
      title: "Search Procore's API",
      description: `Find the right Procore endpoint for anything the dedicated tools don't cover — e.g. prime contracts and owner invoices, change events, punch items, observations, inspections, incidents, schedule, meetings, drawings, specifications, photos, timesheets, correspondence, bidding, custom fields. Searches all ${catalog.count} read-only Procore endpoints and returns each one's path template, required and optional query parameters, and whether it pages. Then call procore_api_get with the path (fill in {project_id} etc.) and the query. Call with no query to see the list of areas.`,
      input: {
        query: z.string().max(200).optional().describe('What you want, in plain words, e.g. "prime contract payments", "punch items", "change events", "meeting minutes".'),
        area: z.string().max(100).optional().describe('Optional area filter, e.g. "Construction Financials", "Quality & Safety", "Project Management/Drawings".'),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 15)."),
      },
    },
    async ({ query, area, limit }) => ({
      catalog: `${catalog.source}, ${catalog.count} GET endpoints`,
      ...searchCatalog(query, area, limit ?? 15),
      how_to_call:
        "procore_api_get with path = the path template with {placeholders} replaced by real IDs, and query = required_query (project_id / company_id etc.) plus any filters. Lists page with page/per_page (max 100) or all_pages:true.",
    }),
  );
}
