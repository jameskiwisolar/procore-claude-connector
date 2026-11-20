/**
 * Draft-only creation tools. Each creates ONE item in Procore in its Draft
 * state; the user reviews and submits it in Procore. Status is never taken
 * from input. There are no tools to edit, submit, approve or delete.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { postDraft } from "../procore-drafts";
import { defineTool, companyIdSchema, projectIdSchema, idSchema, resolveCompanyId, ToolInputError } from "./define";
import { clean, money, nameOf, webLink, DATE_RE } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export const DRAFT_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const dateSchema = z.string().regex(DATE_RE, "use YYYY-MM-DD");
const ids = z.array(idSchema).max(50);
const num = (v: string | number | undefined) => (v === undefined ? undefined : Number(v));
const numIds = (v: (string | number)[] | undefined) => v?.map(Number);

const impactSchema = z
  .object({
    status: z.enum(["yes_known", "yes_unknown", "no_impact", "tbd", "n_a"]),
    value: z.number().optional().describe("Days (schedule) or NZD (cost), when status is yes_known."),
  })
  .optional();

const lineItemSchema = z.object({
  description: z.string().max(500),
  amount: z.number().optional().describe("Line total in NZD (for amount-based items)."),
  quantity: z.number().optional(),
  unit_cost: z.number().optional().describe("NZD per unit."),
  uom: z.string().max(20).optional().describe("Unit of measure from the company's list, e.g. ea, m, hr."),
  cost_code_id: idSchema.optional(),
  line_item_type_id: idSchema.optional().describe("Cost type / category id."),
  wbs_code_id: idSchema.optional().describe("Budget code id (needed where the project uses WBS budget codes)."),
});

function lineItemBody(li: z.infer<typeof lineItemSchema>) {
  return clean({
    description: li.description,
    amount: li.amount !== undefined ? String(li.amount) : undefined,
    quantity: li.quantity !== undefined ? String(li.quantity) : undefined,
    unit_cost: li.unit_cost !== undefined ? String(li.unit_cost) : undefined,
    uom: li.uom,
    cost_code_id: num(li.cost_code_id),
    line_item_type_id: num(li.line_item_type_id),
    wbs_code_id: num(li.wbs_code_id),
  });
}

const REVIEW_NOTE = "Created as a DRAFT. Nothing has been sent, submitted or approved — open it in Procore to review, edit and submit.";

/** Procore must hand back a draft. If it ever doesn't, say so loudly. */
function draftCheck(isDraft: boolean, what: string): string | undefined {
  return isDraft ? undefined : `WARNING: Procore did not report this ${what} as a draft. Check it in Procore straight away.`;
}

export function registerDraftTools(server: McpServer) {
  defineTool(
    server,
    "procore_draft_rfi",
    {
      title: "Create a draft RFI",
      description: `Create an RFI in Procore as a DRAFT (never sent). The user reviews and sends it from Procore. Get people ids (rfi_manager_id, assignee_ids, distribution_ids, received_from_login_information_id) from procore_list_project_users. rfi_manager_id defaults to the signed-in user. Only set fields the user gave you or clearly implied. Show the user what you're about to create before calling.`,
      annotations: DRAFT_ANNOTATIONS,
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        subject: z.string().min(3).max(255),
        question: z.string().min(3).max(20_000).describe("The question body (plain text)."),
        rfi_manager_id: idSchema.optional().describe("Defaults to the signed-in user."),
        assignee_ids: ids.optional(),
        distribution_ids: ids.optional(),
        received_from_login_information_id: idSchema.optional(),
        responsible_contractor_id: idSchema.optional().describe("Vendor (company) id."),
        due_date: dateSchema.optional().describe("YYYY-MM-DD. Procore only lets admins set this."),
        cost_impact: impactSchema,
        schedule_impact: impactSchema,
        location_id: idSchema.optional(),
        specification_section_id: idSchema.optional(),
        cost_code_id: idSchema.optional(),
        drawing_number: z.string().max(100).optional(),
        reference: z.string().max(255).optional(),
        private: z.boolean().optional(),
        file_version_ids: ids.optional().describe("Attach existing Procore Documents file versions (ids from procore_get_file)."),
      },
    },
    async (a, session) => {
      const companyId = resolveCompanyId(a.company_id);
      const rfi = clean({
        subject: a.subject,
        rfi_manager_id: Number(a.rfi_manager_id ?? session.user.id),
        assignee_ids: numIds(a.assignee_ids),
        distribution_ids: numIds(a.distribution_ids),
        received_from_login_information_id: num(a.received_from_login_information_id),
        responsible_contractor_id: num(a.responsible_contractor_id),
        due_date: a.due_date,
        cost_impact: a.cost_impact,
        schedule_impact: a.schedule_impact,
        location_id: num(a.location_id),
        specification_section_id: num(a.specification_section_id),
        cost_code_id: num(a.cost_code_id),
        drawing_number: a.drawing_number,
        reference: a.reference,
        private: a.private,
        question: clean({ body: a.question, file_version_ids: numIds(a.file_version_ids) }),
      }) as Obj;
      rfi.draft = true; // always, last
      const r = await postDraft<Obj>(session, "rfi", `/rest/v1.0/projects/${a.project_id}/rfis`, companyId, { rfi });
      return clean({
        created: "draft RFI",
        id: r.id,
        number: r.full_number ?? r.number,
        subject: r.subject,
        status: r.status,
        rfi_manager: nameOf(r.rfi_manager),
        assignees: Array.isArray(r.assignees) ? r.assignees.map(nameOf) : undefined,
        link: r.id ? webLink(a.project_id, `rfi/show/${r.id}`) : undefined,
        next_step: REVIEW_NOTE,
        warning: draftCheck(r.draft === true || String(r.status).toLowerCase() === "draft", "RFI"),
      });
    },
  );

  defineTool(
    server,
    "procore_draft_commitment",
    {
      title: "Create a draft subcontract or PO",
      description:
        "Create a subcontract (work order contract) or purchase order in Procore with status Draft, optionally with line items (NZD). It is not sent for signature or approval; the user reviews and progresses it in Procore. Get vendor_id from procore_list_company_users (vendor) or procore_search_api (vendors), cost codes / line item types via procore_search_api. Only set fields the user gave you. Show the user what you're about to create before calling.",
      annotations: DRAFT_ANNOTATIONS,
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        type: z.enum(["subcontract", "purchase_order"]),
        title: z.string().min(2).max(255),
        vendor_id: idSchema.optional(),
        number: z.string().max(50).optional().describe("Leave out to let Procore number it."),
        description: z.string().max(20_000).optional(),
        inclusions: z.string().max(20_000).optional().describe("Subcontracts only."),
        exclusions: z.string().max(20_000).optional().describe("Subcontracts only."),
        retainage_percent: z.number().min(0).max(100).optional().describe("Retention %."),
        contract_date: dateSchema.optional(),
        contract_start_date: dateSchema.optional().describe("Subcontracts only."),
        contract_estimated_completion_date: dateSchema.optional().describe("Subcontracts only."),
        delivery_date: dateSchema.optional().describe("POs only."),
        payment_terms: z.string().max(500).optional().describe("POs only."),
        ship_to_address: z.string().max(500).optional().describe("POs only."),
        bill_to_address: z.string().max(500).optional().describe("POs only."),
        assignee_id: idSchema.optional().describe("POs only."),
        accounting_method: z.enum(["amount", "unit"]).optional(),
        private: z.boolean().optional(),
        line_items: z.array(lineItemSchema).max(200).optional(),
      },
    },
    async (a, session) => {
      const companyId = resolveCompanyId(a.company_id);
      const isSub = a.type === "subcontract";
      const common = {
        title: a.title,
        vendor_id: num(a.vendor_id),
        number: a.number,
        description: a.description,
        retainage_percent: a.retainage_percent !== undefined ? String(a.retainage_percent) : undefined,
        contract_date: a.contract_date,
        accounting_method: a.accounting_method,
        private: a.private,
      };
      const specific = isSub
        ? {
            inclusions: a.inclusions,
            exclusions: a.exclusions,
            contract_start_date: a.contract_start_date,
            contract_estimated_completion_date: a.contract_estimated_completion_date,
          }
        : {
            delivery_date: a.delivery_date,
            payment_terms: a.payment_terms,
            ship_to_address: a.ship_to_address,
            bill_to_address: a.bill_to_address,
            assignee_id: num(a.assignee_id),
          };
      const contract = clean({ ...common, ...specific }) as Obj;
      contract.status = "Draft"; // always, last
      contract.executed = false;
      const key = isSub ? "work_order_contract" : "purchase_order_contract";
      const base = isSub ? "/rest/v1.0/work_order_contracts" : "/rest/v1.0/purchase_order_contracts";
      const r = await postDraft<Obj>(session, isSub ? "subcontract" : "purchase_order", base, companyId, {
        project_id: Number(a.project_id),
        [key]: contract,
      });

      const lineResults: Obj[] = [];
      for (const li of a.line_items ?? []) {
        try {
          const lr = await postDraft<Obj>(session, isSub ? "subcontract_line_item" : "purchase_order_line_item", `${base}/${r.id}/line_items`, companyId, {
            project_id: Number(a.project_id),
            line_item: lineItemBody(li),
          });
          lineResults.push({ description: li.description, ok: true, amount: money(lr.amount) ?? li.amount });
        } catch (e) {
          lineResults.push({ description: li.description, ok: false, error: e instanceof Error ? e.message : "failed" });
        }
      }
      const failed = lineResults.filter((x) => !x.ok).length;
      return clean({
        created: `draft ${isSub ? "subcontract" : "purchase order"}`,
        id: r.id,
        number: r.number,
        title: r.title,
        vendor: nameOf(r.vendor),
        status: r.status,
        line_items: lineResults.length ? lineResults : undefined,
        line_items_note: failed ? `${failed} line item(s) failed — the draft exists; add them in Procore.` : undefined,
        where: "Procore → Commitments",
        next_step: REVIEW_NOTE,
        warning: draftCheck(String(r.status).toLowerCase() === "draft", "commitment"),
      });
    },
  );

  defineTool(
    server,
    "procore_draft_potential_change_order",
    {
      title: "Create a draft potential change order",
      description:
        "Create a potential change order (PCO) in Procore with status draft, against a prime contract or a commitment (contract_id), optionally with line items (NZD). It is not priced, submitted or approved; the user does that in Procore. Find contract ids with procore_list_commitments or procore_search_api (prime contracts). Show the user what you're about to create before calling.",
      annotations: DRAFT_ANNOTATIONS,
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        contract_id: idSchema.describe("Prime contract or commitment id the PCO belongs to."),
        title: z.string().min(2).max(255),
        description: z.string().max(20_000).optional(),
        number: z.string().max(50).optional(),
        due_date: dateSchema.optional(),
        schedule_impact_days: z.number().int().optional(),
        prime_change_event_id: idSchema.optional(),
        commitment_change_event_id: idSchema.optional(),
        line_items: z.array(lineItemSchema).max(200).optional(),
      },
    },
    async (a, session) => {
      const companyId = resolveCompanyId(a.company_id);
      const co = clean({
        title: a.title,
        description: a.description,
        number: a.number,
        due_date: a.due_date,
        schedule_impact_amount: a.schedule_impact_days,
        prime_change_event_id: num(a.prime_change_event_id),
        commitment_change_event_id: num(a.commitment_change_event_id),
      }) as Obj;
      co.status = "draft"; // always, last
      const r = await postDraft<Obj>(session, "potential_change_order", "/rest/v1.0/potential_change_orders", companyId, {
        project_id: Number(a.project_id),
        contract_id: Number(a.contract_id),
        change_order: co,
      });
      const lineResults: Obj[] = [];
      for (const li of a.line_items ?? []) {
        try {
          await postDraft(session, "pco_line_item", `/rest/v1.0/potential_change_orders/${r.id}/line_items`, companyId, {
            project_id: Number(a.project_id),
            line_item: lineItemBody(li),
          });
          lineResults.push({ description: li.description, ok: true });
        } catch (e) {
          lineResults.push({ description: li.description, ok: false, error: e instanceof Error ? e.message : "failed" });
        }
      }
      const failed = lineResults.filter((x) => !x.ok).length;
      return clean({
        created: "draft potential change order",
        id: r.id,
        number: r.number,
        title: r.title,
        status: r.status,
        line_items: lineResults.length ? lineResults : undefined,
        line_items_note: failed ? `${failed} line item(s) failed — the draft exists; add them in Procore.` : undefined,
        where: "Procore → Change Orders (or the contract's Change Orders tab)",
        next_step: REVIEW_NOTE,
        warning: draftCheck(String(r.status).toLowerCase() === "draft", "change order"),
      });
    },
  );

  defineTool(
    server,
    "procore_draft_direct_cost",
    {
      title: "Create a draft direct cost",
      description:
        "Create a direct cost (invoice, expense, payroll or subcontractor invoice) in Procore with status draft, with line items (NZD). It is not posted for approval; the user reviews and submits it in Procore. vendor_id is required; invoice_number is required for invoices. Line items need a budget code (wbs_code_id) — find codes with procore_search_api (budget codes / WBS codes). Show the user what you're about to create before calling.",
      annotations: DRAFT_ANNOTATIONS,
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        direct_cost_type: z.enum(["invoice", "expense", "payroll", "subcontractor_invoice"]),
        vendor_id: idSchema,
        invoice_number: z.string().max(100).optional(),
        direct_cost_date: dateSchema.optional(),
        received_date: dateSchema.optional(),
        payment_date: dateSchema.optional(),
        description: z.string().max(5000).optional(),
        terms: z.string().max(500).optional(),
        line_items: z
          .array(
            z.object({
              wbs_code_id: idSchema.describe("Budget code id."),
              description: z.string().max(500).optional(),
              amount: z.number().optional().describe("Line total, NZD."),
              quantity: z.number().optional(),
              unit_cost: z.number().optional(),
              uom: z.string().max(20).optional(),
            }),
          )
          .min(1)
          .max(200),
      },
    },
    async (a, session) => {
      if (a.direct_cost_type === "invoice" && !a.invoice_number) throw new ToolInputError("invoice_number is required for an invoice.");
      const companyId = resolveCompanyId(a.company_id);
      const dc = clean({
        direct_cost_type: a.direct_cost_type,
        vendor_id: Number(a.vendor_id),
        invoice_number: a.invoice_number,
        direct_cost_date: a.direct_cost_date,
        received_date: a.received_date,
        payment_date: a.payment_date,
        description: a.description,
        terms: a.terms,
        line_items: a.line_items.map((li) =>
          clean({
            wbs_code_id: Number(li.wbs_code_id),
            description: li.description,
            manual_amount: li.amount,
            quantity: li.quantity,
            unit_cost: li.unit_cost,
            uom: li.uom,
          }),
        ),
      }) as Obj;
      dc.status = "draft"; // always, last
      const r = await postDraft<Obj>(session, "direct_cost", `/rest/v1.1/projects/${a.project_id}/direct_costs`, companyId, { direct_cost: dc });
      return clean({
        created: "draft direct cost",
        id: r.id,
        invoice_number: r.invoice_number,
        vendor: nameOf(r.vendor),
        status: r.status,
        total: money(r.grand_total ?? r.total_amount),
        where: "Procore → Direct Costs",
        next_step: REVIEW_NOTE,
        warning: draftCheck(String(r.status).toLowerCase() === "draft", "direct cost"),
      });
    },
  );
}
