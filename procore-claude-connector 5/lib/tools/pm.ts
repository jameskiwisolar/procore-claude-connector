/** RFIs and submittals. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { procoreGet, fetchAll } from "../procore";
import { defineTool, companyIdSchema, projectIdSchema, detailSchema, pageSchema, idSchema, resolveCompanyId } from "./define";
import { clean, nameOf, names, daysOverdue, webLink, attachmentsOf, money } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function impact(v: Obj | null | undefined) {
  if (!v) return undefined;
  return clean({ status: v.status, value: typeof v.value === "string" ? money(v.value) ?? v.value : v.value });
}

export function compactRfi(r: Obj, projectId: string | number) {
  const open = String(r.status ?? "").toLowerCase() === "open";
  const bic = Array.isArray(r.ball_in_courts) && r.ball_in_courts.length ? names(r.ball_in_courts) : [nameOf(r.ball_in_court)].filter(Boolean);
  return clean({
    id: r.id,
    number: r.full_number ?? r.number,
    subject: r.subject,
    status: r.status,
    due_date: r.due_date,
    days_overdue: daysOverdue(r.due_date, open),
    ball_in_court: bic,
    assignees: names(r.assignees),
    rfi_manager: nameOf(r.rfi_manager),
    created_by: nameOf(r.created_by),
    created_at: r.created_at,
    cost_impact: impact(r.cost_impact),
    schedule_impact: impact(r.schedule_impact),
    link: webLink(projectId, `rfi/show/${r.id}`),
  });
}

export function compactRfiDetail(r: Obj, projectId: string | number) {
  return clean({
    ...compactRfi(r, projectId),
    received_from: nameOf(r.received_from),
    specification_section: nameOf(r.specification_section) ?? r.specification_section?.number,
    distribution: names(r.distribution_list),
    questions: (r.questions ?? []).map((q: Obj) =>
      clean({
        question: q.plain_text_body ?? q.body,
        asked_by: nameOf(q.created_by),
        date: q.question_date ?? q.created_at,
        attachments: attachmentsOf(q.attachments),
        answers: (q.answers ?? []).map((a: Obj) =>
          clean({
            official: a.official === true,
            answer: a.plain_text_body ?? a.body,
            answered_by: nameOf(a.created_by),
            date: a.answer_date ?? a.created_at,
            attachments: attachmentsOf(a.attachments),
          }),
        ),
      }),
    ),
  });
}

export function compactSubmittal(s: Obj, projectId: string | number) {
  const statusName = nameOf(s.status) ?? s.status;
  return clean({
    id: s.id,
    number: s.formatted_number ?? s.number,
    revision: s.revision,
    title: s.title,
    type: nameOf(s.type),
    status: statusName,
    ball_in_court: names(s.ball_in_court),
    submittal_manager: nameOf(s.submittal_manager),
    responsible_contractor: nameOf(s.responsible_contractor),
    due_date: s.due_date,
    required_on_site_date: s.required_on_site_date,
    package: s.submittal_package?.title,
    approvers: (s.approvers ?? []).map((a: Obj) =>
      clean({
        name: nameOf(a.user) ?? a.name,
        type: a.approver_type,
        response: nameOf(a.response) ?? a.response?.considered,
        due_date: a.due_date,
        returned_date: a.returned_date,
        step: a.workflow_group_number,
      }),
    ),
    link: webLink(projectId, `submittal_logs/${s.id}`),
  });
}

export function registerPmTools(server: McpServer) {
  defineTool(
    server,
    "procore_list_rfis",
    {
      title: "List RFIs",
      description:
        "List RFIs on a project with number, subject, status, due date, days overdue, ball-in-court, assignees and impacts. Default shows open RFIs. Use ball_in_court_me to see only RFIs waiting on the signed-in user. Get project_id from procore_find_project.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        status: z.enum(["open", "closed", "draft", "all"]).optional().describe("Default open."),
        ball_in_court_me: z.boolean().optional().describe("Only RFIs where the ball is in the signed-in user's court."),
        search: z.string().max(100).optional().describe("Search subject or number."),
        page: pageSchema,
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, status, ball_in_court_me, search, page, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const st = status ?? "open";
      const r = await procoreGet<Obj[]>(session, `/rest/v1.0/projects/${project_id}/rfis`, {
        companyId,
        page,
        query: {
          "filters[status]": st === "all" ? undefined : st,
          "filters[ball_in_court_id]": ball_in_court_me ? session.user.id : undefined,
          search,
        },
      });
      const items = r.data ?? [];
      return {
        project_id,
        status: st,
        total: r.total ?? items.length,
        page: r.page,
        has_more: r.hasNext,
        items: detail === "full" ? items : items.map((x) => compactRfi(x, project_id)),
      };
    },
  );

  defineTool(
    server,
    "procore_get_rfi",
    {
      title: "Get an RFI",
      description: "Full RFI: question(s), answers (official answer flagged), attachments (name + URL — read them with procore_read_file) and distribution list. Get rfi_id from procore_list_rfis.",
      input: { company_id: companyIdSchema, project_id: projectIdSchema, rfi_id: idSchema, detail: detailSchema },
    },
    async ({ company_id, project_id, rfi_id, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const r = await procoreGet<Obj>(session, `/rest/v1.0/projects/${project_id}/rfis/${rfi_id}`, { companyId, paginate: false });
      return detail === "full" ? r.data : compactRfiDetail(r.data, project_id);
    },
  );

  defineTool(
    server,
    "procore_list_submittals",
    {
      title: "List submittals",
      description:
        "List submittals on a project: number, revision, title, type, status, ball-in-court, manager, due and required-on-site dates, package, and approver steps. Optional status is matched by name (e.g. \"Open\", \"Approved\", \"Draft\"). Get project_id from procore_find_project.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        status: z.string().max(50).optional().describe('Status name to match, e.g. "Open", "Draft", "Approved", "Closed". Omit for all.'),
        ball_in_court_me: z.boolean().optional().describe("Only submittals waiting on the signed-in user."),
        search: z.string().max(100).optional().describe("Text search across submittals."),
        page: pageSchema,
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, status, ball_in_court_me, search, page, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const path = `/rest/v1.1/projects/${project_id}/submittals`;
      const query = {
        "filters[ball_in_court_id]": ball_in_court_me ? session.user.id : undefined,
        "filters[query]": search,
      };
      const shape = (xs: Obj[]) => (detail === "full" ? xs : xs.map((x) => compactSubmittal(x, project_id)));

      if (status) {
        // Procore only filters submittals by numeric status id, so match by name here.
        const want = status.trim().toLowerCase();
        const all = await fetchAll<Obj>(session, path, { companyId, query });
        const matched = all.items.filter((s) => {
          const n = String(nameOf(s.status) ?? s.status ?? "").toLowerCase();
          const general = String(s.status?.status ?? "").toLowerCase();
          return n === want || general === want;
        });
        const p = page ?? 1;
        const slice = matched.slice((p - 1) * 100, p * 100);
        return { project_id, status, total: matched.length, page: p, has_more: matched.length > p * 100, truncated_scan: all.truncated, items: shape(slice) };
      }
      const r = await procoreGet<Obj[]>(session, path, { companyId, page, query });
      return { project_id, total: r.total ?? r.data.length, page: r.page, has_more: r.hasNext, items: shape(r.data ?? []) };
    },
  );

  defineTool(
    server,
    "procore_get_submittal",
    {
      title: "Get a submittal",
      description: "Full submittal including approver workflow, responses and attachments (read them with procore_read_file). Get submittal_id from procore_list_submittals.",
      input: { company_id: companyIdSchema, project_id: projectIdSchema, submittal_id: idSchema, detail: detailSchema },
    },
    async ({ company_id, project_id, submittal_id, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const r = await procoreGet<Obj>(session, `/rest/v1.1/projects/${project_id}/submittals/${submittal_id}`, { companyId, paginate: false });
      if (detail === "full") return r.data;
      const s = r.data;
      return clean({
        ...compactSubmittal(s, project_id),
        description: s.description,
        lead_time: s.lead_time,
        submit_by: s.submit_by,
        location: nameOf(s.location),
        specification_section: nameOf(s.specification_section) ?? s.specification_section?.number,
        distribution: names(s.distribution_members),
        attachments: attachmentsOf(s.attachments),
      });
    },
  );
}
