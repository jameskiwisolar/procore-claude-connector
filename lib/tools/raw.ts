/** procore_api_get: read-only escape hatch for endpoints without a dedicated tool. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { procoreGet } from "../procore";
import { defineTool, companyIdSchema, resolveCompanyId, ToolInputError } from "./define";

const PATH_RE = /^\/rest\/v[12]\.\d+\/[A-Za-z0-9_\-/.]+$/;

/** Throws ToolInputError unless `path` is a safe, relative Procore REST path. */
export function validateApiPath(path: string): string {
  const p = path.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith("//")) throw new ToolInputError("path must be a relative Procore REST path, not a URL.");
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
        "Escape hatch: GET any Procore REST endpoint not covered by the other tools, e.g. /rest/v1.0/projects/{project_id}/punch_items or /rest/v1.0/observations/items?project_id=…. Read-only (GET only). path must start with /rest/v1.x/ or /rest/v2.x/; put query parameters (project_id, filters[...], page, per_page) in `query`. Returns raw JSON.",
      input: {
        company_id: companyIdSchema,
        path: z.string().min(7).max(300).describe("e.g. /rest/v1.0/projects/123/punch_items"),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('Query parameters, e.g. {"project_id": 123, "filters[status]": "open", "page": 1}'),
      },
    },
    async ({ company_id, path, query }, session) => {
      const companyId = resolveCompanyId(company_id);
      const safe = validateApiPath(path);
      const r = await procoreGet<unknown>(session, safe, { companyId, query: query ?? {}, paginate: false });
      return { path: safe, total: r.total, has_more: r.hasNext, data: r.data };
    },
  );
}
