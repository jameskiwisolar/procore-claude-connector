/** Project/company users, documents and files. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { procoreGet, fetchAll } from "../procore";
import { defineTool, companyIdSchema, projectIdSchema, detailSchema, idSchema, resolveCompanyId } from "./define";
import { clean, nameOf } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function compactProjectUser(u: Obj) {
  return clean({
    id: u.id,
    name: u.name,
    email: u.email_address ?? u.login,
    company: nameOf(u.vendor),
    job_title: u.job_title,
    permission_template: nameOf(u.permission_template),
    is_employee: u.is_employee,
    is_active: u.is_active,
    last_login_at: u.last_login_at,
  });
}

export function compactFolderListing(f: Obj) {
  return clean({
    id: f.id,
    name: f.name,
    path: f.name_with_path,
    parent_id: f.parent_id,
    folders: (f.folders ?? []).map((x: Obj) =>
      clean({ id: x.id, name: x.name, updated_at: x.updated_at, private: x.private, has_children: x.has_children }),
    ),
    files: (f.files ?? []).map((x: Obj) =>
      clean({ id: x.id, name: x.name, size: x.size, updated_at: x.updated_at, private: x.private, file_type: x.file_type }),
    ),
  });
}

export function compactFile(f: Obj) {
  const versions = (f.file_versions ?? []).map((v: Obj) =>
    clean({
      version: v.number,
      size: v.size,
      notes: v.notes,
      uploaded_by: nameOf(v.created_by),
      uploaded_at: v.created_at,
      download_url: v.url ?? v.prostore_file?.url,
    }),
  );
  const latest = versions.reduce((a: Obj | null, v: Obj) => (!a || (v.version ?? 0) > (a.version ?? 0) ? v : a), null);
  return clean({
    id: f.id,
    name: f.name,
    path: f.name_with_path,
    size: f.size,
    private: f.private,
    updated_at: f.updated_at,
    uploaded_by: latest?.uploaded_by,
    download_url: latest?.download_url,
    download_note: latest?.download_url ? "Signed Procore link; it expires after a short time." : undefined,
    versions,
  });
}

export function registerPeopleDocsTools(server: McpServer) {
  defineTool(
    server,
    "procore_list_project_users",
    {
      title: "List project directory",
      description: "People in a project's directory: name, email, company, job title, permission template and last login. Get project_id from procore_find_project.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        search: z.string().max(100).optional().describe("Filter by name, email or company."),
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, search, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const r = await fetchAll<Obj>(session, `/rest/v1.0/projects/${project_id}/users`, {
        companyId,
        query: { "filters[search]": search },
      });
      return { project_id, count: r.items.length, truncated: r.truncated, items: detail === "full" ? r.items : r.items.map(compactProjectUser) };
    },
  );

  defineTool(
    server,
    "procore_list_company_users",
    {
      title: "List company directory",
      description: "People in the company directory: name, email, company (vendor), job title, employee flag and active flag.",
      input: {
        company_id: companyIdSchema,
        search: z.string().max(100).optional().describe("Matches name, email, job title or company."),
        detail: detailSchema,
      },
    },
    async ({ company_id, search, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const r = await fetchAll<Obj>(session, `/rest/v1.0/companies/${companyId}/users`, {
        companyId,
        query: { "filters[search]": search },
      });
      return {
        company_id: companyId,
        count: r.items.length,
        truncated: r.truncated,
        items: detail === "full" ? r.items : r.items.map(compactProjectUser),
      };
    },
  );

  defineTool(
    server,
    "procore_list_documents",
    {
      title: "Browse project documents",
      description:
        "Browse a project's Documents tool. Without folder_id, lists the top-level folders and files; pass a folder id to go inside it. Returns ids, names, sizes, updated dates and private flags. To read a file's contents use procore_read_file with its id.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        folder_id: idSchema.optional().describe("Folder to open. Omit for the root."),
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, folder_id, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const path = folder_id ? `/rest/v1.0/folders/${folder_id}` : "/rest/v1.0/folders";
      const r = await procoreGet<Obj>(session, path, { companyId, query: { project_id }, paginate: false });
      return detail === "full" ? r.data : compactFolderListing(r.data);
    },
  );

  defineTool(
    server,
    "procore_get_file",
    {
      title: "Get a document file",
      description:
        "Details of one file in the Documents tool: name, versions, uploader and a signed download URL. To read what's inside the file, use procore_read_file. Get file_id from procore_list_documents.",
      input: { company_id: companyIdSchema, project_id: projectIdSchema, file_id: idSchema, detail: detailSchema },
    },
    async ({ company_id, project_id, file_id, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const r = await procoreGet<Obj>(session, `/rest/v1.0/files/${file_id}`, { companyId, query: { project_id }, paginate: false });
      return detail === "full" ? r.data : compactFile(r.data);
    },
  );
}
