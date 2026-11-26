/** whoami, companies and projects. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getConfig } from "../config";
import { procoreGet, fetchAll } from "../procore";
import { defineTool, companyIdSchema, detailSchema, idSchema, resolveCompanyId } from "./define";
import { clean, nameOf } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function compactProject(p: Obj) {
  return clean({
    id: p.id,
    project_number: p.project_number,
    name: p.name,
    stage: nameOf(p.project_stage) ?? p.stage,
    status: p.active === false ? "Inactive" : p.active === true ? "Active" : undefined,
    city: p.city,
    state_code: p.state_code,
    start_date: p.start_date,
    completion_date: p.completion_date,
  });
}

export async function listProjects(session: Parameters<typeof procoreGet>[0], companyId: string, status: "Active" | "Inactive" | "All") {
  return fetchAll<Obj>(session, "/rest/v1.1/projects", {
    companyId,
    query: { company_id: companyId, "filters[by_status]": status },
  });
}

/** Score how well a project matches a free-text query. 0 = no match. */
export function projectScore(p: Obj, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const name = String(p.name ?? "").toLowerCase();
  const num = String(p.project_number ?? "").toLowerCase();
  const display = String(p.display_name ?? "").toLowerCase();
  if (num && num === q) return 100;
  if (name === q) return 95;
  if (name.startsWith(q)) return 80;
  if (name.includes(q) || display.includes(q)) return 70;
  if (num && num.includes(q)) return 60;
  const words = q.split(/\s+/).filter(Boolean);
  const hits = words.filter((w) => name.includes(w) || display.includes(w) || num === w).length;
  return hits ? Math.round((40 * hits) / words.length) : 0;
}

export function registerCoreTools(server: McpServer) {
  defineTool(
    server,
    "procore_whoami",
    {
      title: "Who am I in Procore",
      description: "Show which Procore user this connection is signed in as (id, login email, name). Use it to confirm whose permissions apply.",
      input: {},
    },
    async (_args, session) => {
      const r = await procoreGet<Obj>(session, "/rest/v1.0/me", { paginate: false });
      return { id: r.data.id, login: r.data.login, name: r.data.name };
    },
  );

  defineTool(
    server,
    "procore_list_companies",
    {
      title: "List Procore companies",
      description:
        "List the Procore companies the signed-in user can access (id, name, is_active). The company id is needed by almost every other tool. Kiwi Solar Limited is usually the one you want.",
      input: { detail: detailSchema },
    },
    async ({ detail }, session) => {
      const { items } = await fetchAll<Obj>(session, "/rest/v1.0/companies");
      const allowed = getConfig().allowedCompanyIds;
      const visible = allowed.length ? items.filter((c) => allowed.includes(String(c.id))) : items;
      return {
        items: detail === "full" ? visible : visible.map((c) => clean({ id: c.id, name: c.name, is_active: c.is_active })),
      };
    },
  );

  defineTool(
    server,
    "procore_list_projects",
    {
      title: "List Procore projects",
      description:
        "List projects in a company, with id, project number, name, stage, status, city and dates. To look up one project by name or number (e.g. \"Waitoki\" or \"805\"), use procore_find_project instead.",
      input: {
        company_id: companyIdSchema,
        status: z.enum(["Active", "Inactive", "All"]).optional().describe("Default Active."),
        search: z.string().max(100).optional().describe("Optional filter on project name or number."),
        detail: detailSchema,
      },
    },
    async ({ company_id, status, search, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const { items, total, truncated } = await listProjects(session, companyId, status ?? "Active");
      const filtered = search ? items.filter((p) => projectScore(p, search) > 0) : items;
      return {
        company_id: companyId,
        count: filtered.length,
        total_in_company: total ?? items.length,
        truncated,
        items: detail === "full" ? filtered : filtered.map(compactProject),
      };
    },
  );

  defineTool(
    server,
    "procore_find_project",
    {
      title: "Find a Procore project",
      description:
        "Find a project by name or number (e.g. \"Waitoki\" or \"805\") and return the best matches with their ids. Start here whenever the user mentions a project — it saves looking up the company and listing every project.",
      input: {
        query: z.string().min(1).max(100).describe("Project name, part of the name, or project number."),
        company_id: companyIdSchema,
        include_inactive: z.boolean().optional().describe("Also search inactive projects. Default true."),
      },
    },
    async ({ query, company_id, include_inactive }, session) => {
      const companyId = resolveCompanyId(company_id);
      const { items } = await listProjects(session, companyId, include_inactive === false ? "Active" : "All");
      const ranked = items
        .map((p) => ({ p, score: projectScore(p, query) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || (a.p.active === b.p.active ? 0 : a.p.active ? -1 : 1))
        .slice(0, 8);
      return {
        company_id: companyId,
        query,
        matches: ranked.map(({ p, score }) => ({ ...compactProject(p), match_score: score })),
        note: ranked.length ? undefined : "No project matched. Try a shorter part of the name, or procore_list_projects with status All.",
      };
    },
  );

  defineTool(
    server,
    "procore_get_project",
    {
      title: "Get a Procore project",
      description: "Full details for one project (address, dates, stage, value, office…). Get project_id from procore_find_project.",
      input: { company_id: companyIdSchema, project_id: idSchema },
    },
    async ({ company_id, project_id }, session) => {
      const companyId = resolveCompanyId(company_id);
      const r = await procoreGet<Obj>(session, `/rest/v1.0/projects/${project_id}`, {
        companyId,
        query: { company_id: companyId },
        paginate: false,
      });
      return r.data;
    },
  );
}
