/** Budget, commitments and change orders. All money is NZD. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { procoreGet, fetchAll, ProcoreApiError, type Session } from "../procore";
import { defineTool, companyIdSchema, projectIdSchema, detailSchema, idSchema, resolveCompanyId } from "./define";
import { clean, money, nameOf } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const DEFAULT_BUDGET_VIEW = "Procore Standard Budget";

const NON_MONEY_KEYS = new Set([
  "id",
  "cost_code",
  "root_cost_code",
  "category",
  "biller",
  "biller_type",
  "biller_id",
  "description",
  "unbudgeted_reason",
  "position",
  "budget_forecast",
  "name",
]);

function costCodeLabel(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === "string") return v;
  const o = v as Obj;
  const code = o.full_code ?? o.code;
  return [code, o.name].filter(Boolean).join(" ") || null;
}

/** Turn a budget row into {cost_code, category, description, ...numeric columns}. */
export function compactBudgetRow(row: Obj) {
  const out: Obj = clean({
    cost_code: costCodeLabel(row.cost_code),
    category: nameOf(row.category) ?? row.category,
    description: row.description ?? (typeof row.biller === "string" ? row.biller : nameOf(row.biller)),
  });
  for (const [k, v] of Object.entries(row)) {
    if (NON_MONEY_KEYS.has(k) || k.endsWith("_id")) continue;
    if (v !== null && typeof v === "object") continue;
    const m = money(v);
    if (m !== null) out[k] = m;
  }
  const forecast = money(row.budget_forecast?.amount);
  if (forecast !== null) out.budget_forecast = forecast;
  return out;
}

export function budgetTotals(rows: Obj[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const r of rows) {
    for (const [k, v] of Object.entries(r)) {
      if (typeof v === "number") totals[k] = Math.round(((totals[k] ?? 0) + v) * 100) / 100;
    }
  }
  return totals;
}

export function compactCommitment(c: Obj, kind: "subcontract" | "purchase_order") {
  return clean({
    id: c.id,
    type: kind,
    number: c.number,
    title: c.title,
    vendor: nameOf(c.vendor),
    status: c.status,
    executed: c.executed,
    grand_total: money(c.grand_total),
    approved_change_orders: money(c.approved_change_orders),
    pending_change_orders: money(c.pending_change_orders),
    revised_contract: money(c.revised_contract),
    pending_revised_contract: money(c.pending_revised_contract),
    total_requisitions: money(c.total_requisitions_amount),
    total_payments: money(c.total_payments),
    percentage_paid: money(c.percentage_paid),
    retainage_percent: money(c.retainage_percent),
    remaining_balance: money(c.remaining_balance_outstanding),
  });
}

export function compactChangeOrder(co: Obj, kind: "commitment" | "prime") {
  return clean({
    id: co.id,
    type: kind,
    number: co.number,
    title: co.title,
    status: co.status,
    executed: co.executed,
    amount: money(co.grand_total ?? co.amount),
    contract_id: co.contract_id,
    contract: nameOf(co.contract),
    due_date: co.due_date,
    reason: nameOf(co.change_order_change_reason) ?? co.change_order_change_reason,
    schedule_impact_days: co.schedule_impact_amount,
    reviewer: nameOf(co.designated_reviewer),
  });
}

async function resolveBudgetView(session: Session, companyId: string, projectId: string | number, viewId?: string | number) {
  if (viewId !== undefined) return { id: String(viewId), name: undefined as string | undefined };
  const { items } = await fetchAll<Obj>(session, "/rest/v1.0/budget_views", { companyId, query: { project_id: projectId } });
  if (!items.length) throw new ProcoreApiError(404, "This project has no budget views (or the Budget tool isn't enabled).");
  const v = items.find((x) => String(x.name).toLowerCase() === DEFAULT_BUDGET_VIEW.toLowerCase()) ?? items[0];
  return { id: String(v.id), name: v.name as string };
}

export function registerFinancialTools(server: McpServer) {
  defineTool(
    server,
    "procore_list_budget_views",
    {
      title: "List budget views",
      description: "List a project's budget views (id, name). Usually you can skip this — procore_get_budget defaults to \"Procore Standard Budget\".",
      input: { company_id: companyIdSchema, project_id: projectIdSchema },
    },
    async ({ company_id, project_id }, session) => {
      const companyId = resolveCompanyId(company_id);
      const { items } = await fetchAll<Obj>(session, "/rest/v1.0/budget_views", { companyId, query: { project_id } });
      return { items: items.map((v) => clean({ id: v.id, name: v.name, description: v.description })) };
    },
  );

  defineTool(
    server,
    "procore_get_budget",
    {
      title: "Get project budget",
      description:
        "Budget line items for a project by cost code: original budget, approved changes, revised budget, committed costs, direct costs, job-to-date, projected cost, forecast and over/under — whichever columns the budget view has — plus a totals row. Money is NZD. Only works if the user's Procore permissions include the Budget tool.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        budget_view_id: idSchema.optional().describe('Defaults to the view named "Procore Standard Budget".'),
        cost_code: z.string().max(50).optional().describe("Only rows whose cost code starts with or contains this text."),
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, budget_view_id, cost_code, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const view = await resolveBudgetView(session, companyId, project_id, budget_view_id);
      const [rows, columns] = await Promise.all([
        fetchAll<Obj>(session, `/rest/v1.0/budget_views/${view.id}/detail_rows`, { companyId, query: { project_id } }),
        procoreGet<Obj[]>(session, `/rest/v1.0/budget_views/${view.id}/budget_detail_columns`, {
          companyId,
          query: { project_id },
          paginate: false,
        }).catch(() => null),
      ]);
      let items = rows.items;
      if (cost_code) {
        const q = cost_code.toLowerCase();
        items = items.filter((r) => (costCodeLabel(r.cost_code) ?? "").toLowerCase().includes(q));
      }
      const compact = items.map(compactBudgetRow);
      return {
        project_id,
        budget_view: clean({ id: view.id, name: view.name }),
        currency: "NZD",
        columns: Array.isArray(columns?.data) ? columns!.data.map((c) => c.name).filter(Boolean) : undefined,
        row_count: items.length,
        truncated: rows.truncated,
        totals: budgetTotals(compact),
        rows: detail === "full" ? items : compact,
      };
    },
  );

  defineTool(
    server,
    "procore_list_commitments",
    {
      title: "List commitments",
      description:
        "List subcontracts and purchase orders on a project: number, title, vendor, status, executed, original value, approved/pending change orders, revised value, requisitions/payments, retention % and remaining balance. Money is NZD.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        type: z.enum(["subcontract", "po", "all"]).optional().describe("Default all."),
        status: z.string().max(50).optional().describe('Status to match, e.g. "Approved", "Draft", "Complete". Omit for all.'),
        vendor: z.string().max(100).optional().describe("Only commitments whose vendor name contains this."),
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, type, status, vendor, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const t = type ?? "all";
      const [subs, pos] = await Promise.all([
        t === "po" ? null : fetchAll<Obj>(session, "/rest/v1.0/work_order_contracts", { companyId, query: { project_id } }),
        t === "subcontract" ? null : fetchAll<Obj>(session, "/rest/v1.0/purchase_order_contracts", { companyId, query: { project_id } }),
      ]);
      let rows: Obj[] = [
        ...(subs?.items ?? []).map((c) => ({ raw: c, kind: "subcontract" as const })),
        ...(pos?.items ?? []).map((c) => ({ raw: c, kind: "purchase_order" as const })),
      ];
      if (status) rows = rows.filter((r) => String(r.raw.status ?? "").toLowerCase() === status.toLowerCase());
      if (vendor) rows = rows.filter((r) => (nameOf(r.raw.vendor) ?? "").toLowerCase().includes(vendor.toLowerCase()));
      const compact = rows.map((r) => compactCommitment(r.raw, r.kind));
      const sum = (k: string) => Math.round(compact.reduce((a, c) => a + (((c as Obj)[k] as number) ?? 0), 0) * 100) / 100;
      return {
        project_id,
        currency: "NZD",
        count: rows.length,
        truncated: !!(subs?.truncated || pos?.truncated),
        totals: {
          grand_total: sum("grand_total"),
          approved_change_orders: sum("approved_change_orders"),
          pending_change_orders: sum("pending_change_orders"),
          revised_contract: sum("revised_contract"),
          total_payments: sum("total_payments"),
          remaining_balance: sum("remaining_balance"),
        },
        items: detail === "full" ? rows.map((r) => r.raw) : compact,
      };
    },
  );

  defineTool(
    server,
    "procore_list_change_orders",
    {
      title: "List change orders",
      description:
        "List commitment change orders (on subcontracts/POs) and prime contract change orders (with the client) on a project: number, title, status, amount, linked contract. Money is NZD.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        type: z.enum(["commitment", "prime", "all"]).optional().describe("Default all."),
        status: z.string().max(50).optional().describe('Status to match, e.g. "approved", "pending", "draft". Omit for all.'),
        contract_id: idSchema.optional().describe("Only change orders on this commitment/contract."),
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, type, status, contract_id, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const t = type ?? "all";
      const query = { "filters[contract_id]": contract_id };
      const get = (kind: "commitment" | "prime") =>
        procoreGet<Obj[]>(session, `/rest/v1.0/projects/${project_id}/${kind}_change_orders`, { companyId, query, paginate: false })
          .then((r) => (Array.isArray(r.data) ? r.data : []).map((raw) => ({ raw, kind })))
          .catch((e) => {
            if (e instanceof ProcoreApiError && (e.status === 403 || e.status === 404)) return { error: e.message, kind };
            throw e;
          });
      const results = await Promise.all([t !== "prime" ? get("commitment") : null, t !== "commitment" ? get("prime") : null]);
      let rows: { raw: Obj; kind: "commitment" | "prime" }[] = [];
      const notes: string[] = [];
      for (const r of results) {
        if (!r) continue;
        if (Array.isArray(r)) rows.push(...r);
        else notes.push(`${r.kind} change orders: ${r.error}`);
      }
      if (status) rows = rows.filter((r) => String(r.raw.status ?? "").toLowerCase() === status.toLowerCase());
      const compact = rows.map((r) => compactChangeOrder(r.raw, r.kind));
      return {
        project_id,
        currency: "NZD",
        count: rows.length,
        total_amount: Math.round(compact.reduce((a, c) => a + ((c.amount as number) ?? 0), 0) * 100) / 100,
        notes: notes.length ? notes : undefined,
        items: detail === "full" ? rows.map((r) => r.raw) : compact,
      };
    },
  );
}
