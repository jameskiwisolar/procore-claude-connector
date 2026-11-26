/** procore_api_get: read-only access to any Procore REST endpoint (find them with procore_search_api). */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { procoreGet, fetchAll, ProcoreApiError } from "../procore";
import { defineTool, companyIdSchema, resolveCompanyId, ToolInputError } from "./define";

const PATH_RE = /^\/rest\/v[12]\.\d+\/[A-Za-z0-9_\-/.]+$/;

/** Throws ToolInputError unless `path` is a safe, relative Procore REST path. */
export function validateApiPath(path: string): string {
  const p = path.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith("//")) throw new ToolInputError("path must be a relative Procore REST path, not a URL.");
  if (p.includes("{") || p.includes("}")) throw new ToolInputError("Replace the {placeholders} in the path with real IDs first.");
  if (p.includes("..") || p.includes("//") || p.includes("\\") || p.includes("%")) throw new ToolInputError("path contains disallowed characters.");
  if (p.includes("?") || p.includes("#")) throw new ToolInputError("Put query parameters in `query`, not in `path`.");
  if (!PATH_RE.test(p)) throw new ToolInputError("path must start with /rest/v1.x/ or /rest/v2.x/ and contain only letters, numbers, - _ . /");
  return p;
}

export function registerRawTool(server: McpServer) {
  defineTool(
    server,
    "procore_api_get",
    {
      title: "Procore API GET (read-only)",
      description:
        "Read any Procore REST endpoint (GET only) — use procore_search_api first to find the path and its required parameters. path must start with /rest/v1.x/ or /rest/v2.x/ with real IDs in place of {placeholders}; put query parameters (project_id, filters[...], page, per_page) in `query`. Set all_pages:true to collect every page of a list (up to 1,000 items). Returns raw JSON.",
      input: {
        company_id: companyIdSchema,
        path: z.string().min(7).max(300).describe('e.g. /rest/v1.0/punch_items (with query {"project_id": 123}) or /rest/v1.0/projects/123/rfis'),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]))
          .optional()
          .describe('Query parameters, e.g. {"project_id": 123, "filters[status]": "open", "page": 1}'),
        all_pages: z.boolean().optional().describe("Follow pagination and return every item (capped at 1,000). Only for list endpoints."),
      },
    },
    async ({ company_id, path, query, all_pages }, session) => {
      const companyId = resolveCompanyId(company_id);
      const safe = validateApiPath(path);
      if (all_pages) {
        const q = { ...(query ?? {}) };
        delete q.page;
        delete q.per_page;
        try {
          const r = await fetchAll<unknown>(session, safe, { companyId, query: q });
          return { path: safe, count: r.items.length, total: r.total, truncated: r.truncated, items: r.items };
        } catch (e) {
          if (e instanceof ProcoreApiError && /non-list/.test(e.message)) {
            throw new ToolInputError("That endpoint doesn't return a list, so all_pages doesn't apply. Call it without all_pages.");
          }
          throw e;
        }
      }
      const r = await procoreGet<unknown>(session, safe, { companyId, query: query ?? {}, paginate: false });
      return { path: safe, total: r.total, has_more: r.hasNext, data: r.data };
    },
  );
}
