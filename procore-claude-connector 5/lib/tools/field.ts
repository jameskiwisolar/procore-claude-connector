/**
 * Daily logs and manpower.
 *
 * Procore has no combined "daily_logs" list endpoint: each log type is its own
 * endpoint, and the date range MUST be sent as top-level start_date/end_date
 * (or log_date). filters[...] dates are silently ignored and Procore returns
 * only today's logs — which is what broke the AnythingMCP connector.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fetchAll, ProcoreApiError, ReauthRequired, type Session } from "../procore";
import { defineTool, companyIdSchema, projectIdSchema, detailSchema, resolveCompanyId, ToolInputError } from "./define";
import { clean, nameOf, money, DATE_RE, daysBetween, todayNZ } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export const LOG_TYPES = [
  "manpower_logs",
  "notes_logs",
  "weather_logs",
  "safety_violation_logs",
  "accident_logs",
  "delivery_logs",
  "equipment_logs",
  "visitor_logs",
  "call_logs",
  "inspection_logs",
  "delay_logs",
  "productivity_logs",
  "dumpster_logs",
  "waste_logs",
  "work_logs",
  "quantity_logs",
] as const;
type LogType = (typeof LOG_TYPES)[number];

const DEFAULT_LOG_TYPES: LogType[] = [
  "manpower_logs",
  "notes_logs",
  "weather_logs",
  "safety_violation_logs",
  "accident_logs",
  "delivery_logs",
  "equipment_logs",
  "visitor_logs",
  "inspection_logs",
  "delay_logs",
];

/** Log types where Procore defaults to approved-only unless asked for all. */
const HAS_STATUS_FILTER = new Set<LogType>(["manpower_logs", "notes_logs", "delivery_logs"]);

const MAX_RANGE_DAYS = 92;

export function checkDateRange(start: string, end: string | undefined): { start: string; end: string } {
  const e = end ?? start;
  if (!DATE_RE.test(start) || !DATE_RE.test(e)) throw new ToolInputError("Dates must be YYYY-MM-DD.");
  const span = daysBetween(start, e);
  if (span < 0) throw new ToolInputError("end_date is before start_date.");
  if (span > MAX_RANGE_DAYS) throw new ToolInputError(`Date range is too long (max ${MAX_RANGE_DAYS} days). Split it into smaller ranges.`);
  return { start, end: e };
}

/** Generic compaction for a daily-log entry: flatten objects to names, drop ids/noise. */
export function compactLogEntry(entry: Obj): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(entry)) {
    if (v === null || v === undefined || v === "") continue;
    if (k === "id" || k === "date" || k === "datetime") {
      out[k] = v;
      continue;
    }
    if (k.endsWith("_id") || k === "permissions" || k === "attachments" || k === "images" || k === "updated_at" || k === "position") continue;
    if (Array.isArray(v)) {
      const n = v.map((x) => (x && typeof x === "object" ? nameOf(x) : x)).filter((x) => x != null && x !== "");
      if (n.length) out[k] = n;
      continue;
    }
    if (typeof v === "object") {
      const n = nameOf(v);
      if (n) out[k] = n;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function compactManpower(m: Obj) {
  return clean({
    date: m.date,
    company: nameOf(m.vendor) ?? m.contact?.vendor_name ?? nameOf(m.contact),
    contact: nameOf(m.contact),
    trade: nameOf(m.trade),
    workers: typeof m.num_workers === "number" ? m.num_workers : money(m.num_workers),
    hours_each: money(m.num_hours),
    man_hours: money(m.man_hours),
    location: m.location?.node_name ?? nameOf(m.location),
    cost_code: nameOf(m.cost_code),
    status: m.status,
    notes: m.notes,
  });
}

export function manpowerTotals(rows: ReturnType<typeof compactManpower>[]) {
  const byCompany = new Map<string, { company: string; entries: number; workers: number; man_hours: number }>();
  let workers = 0;
  let manHours = 0;
  for (const r of rows) {
    const key = (r.company as string) ?? "(no company)";
    const t = byCompany.get(key) ?? { company: key, entries: 0, workers: 0, man_hours: 0 };
    const w = (r.workers as number) ?? 0;
    const mh = (r.man_hours as number) ?? w * ((r.hours_each as number) ?? 0);
    t.entries++;
    t.workers += w;
    t.man_hours = Math.round((t.man_hours + mh) * 100) / 100;
    byCompany.set(key, t);
    workers += w;
    manHours += mh;
  }
  return {
    total_worker_days: workers,
    total_man_hours: Math.round(manHours * 100) / 100,
    by_company: [...byCompany.values()].sort((a, b) => b.man_hours - a.man_hours),
  };
}

function logQuery(type: LogType, start: string, end: string, status?: string) {
  return {
    start_date: start,
    end_date: end,
    "filters[status]": HAS_STATUS_FILTER.has(type) ? (status ?? "all") : undefined,
  };
}

async function fetchLogType(session: Session, companyId: string, projectId: string | number, type: LogType, start: string, end: string) {
  return fetchAll<Obj>(session, `/rest/v1.0/projects/${projectId}/${type}`, {
    companyId,
    query: logQuery(type, start, end),
    cap: 500,
  });
}

export function registerFieldTools(server: McpServer) {
  defineTool(
    server,
    "procore_list_daily_logs",
    {
      title: "List daily logs",
      description:
        "Daily log entries for a project over a date range, grouped by log type (manpower, notes, weather, safety, accidents, deliveries, equipment, visitors, inspections, delays…). For a single day, give only start_date (or the same date twice). Max 92 days per call. Get project_id from procore_find_project.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        start_date: z.string().regex(DATE_RE).describe("YYYY-MM-DD"),
        end_date: z.string().regex(DATE_RE).optional().describe("YYYY-MM-DD, inclusive. Defaults to start_date."),
        log_types: z
          .array(z.enum(LOG_TYPES))
          .optional()
          .describe("Which log types to fetch. Defaults to the common ones (manpower, notes, weather, safety, accident, delivery, equipment, visitor, inspection, delay)."),
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, start_date, end_date, log_types, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const { start, end } = checkDateRange(start_date, end_date);
      const types = log_types?.length ? [...new Set(log_types)] : DEFAULT_LOG_TYPES;

      const results = await Promise.all(
        types.map(async (type) => {
          try {
            const r = await fetchLogType(session, companyId, project_id, type, start, end);
            return { type, items: r.items, truncated: r.truncated };
          } catch (e) {
            if (e instanceof ReauthRequired) throw e;
            if (e instanceof ProcoreApiError && e.status < 500 && e.status !== 429) return { type, error: e.message };
            throw e;
          }
        }),
      );

      const logs: Obj = {};
      const counts: Record<string, number> = {};
      const unavailable: Record<string, string> = {};
      for (const r of results) {
        if ("error" in r) {
          unavailable[r.type] = r.error!;
          continue;
        }
        counts[r.type] = r.items.length;
        if (!r.items.length) continue;
        logs[r.type] =
          detail === "full" ? r.items : r.type === "manpower_logs" ? r.items.map(compactManpower) : r.items.map(compactLogEntry);
        if (r.truncated) logs[`${r.type}_truncated`] = true;
      }
      return clean({
        project_id,
        start_date: start,
        end_date: end,
        counts,
        logs,
        unavailable: Object.keys(unavailable).length ? unavailable : undefined,
        note: Object.values(counts).every((c) => c === 0) ? "No log entries in this range for the selected log types." : undefined,
      });
    },
  );

  defineTool(
    server,
    "procore_list_manpower",
    {
      title: "List manpower",
      description:
        "Manpower log entries for a project over a date range (date, company/trade, workers, hours, location, notes) plus totals per company. For a single day give only start_date. Max 92 days per call. Defaults to the last 7 days.",
      input: {
        company_id: companyIdSchema,
        project_id: projectIdSchema,
        start_date: z.string().regex(DATE_RE).optional().describe("YYYY-MM-DD. Defaults to 6 days before end_date."),
        end_date: z.string().regex(DATE_RE).optional().describe("YYYY-MM-DD, inclusive. Defaults to today (NZ)."),
        status: z.enum(["all", "approved", "pending"]).optional().describe("Default all."),
        detail: detailSchema,
      },
    },
    async ({ company_id, project_id, start_date, end_date, status, detail }, session) => {
      const companyId = resolveCompanyId(company_id);
      const endD = end_date ?? (start_date && !end_date ? start_date : todayNZ());
      const startD =
        start_date ?? new Date(Date.parse(endD + "T00:00:00Z") - 6 * 86_400_000).toISOString().slice(0, 10);
      const { start, end } = checkDateRange(startD, endD);
      const r = await fetchAll<Obj>(session, `/rest/v1.0/projects/${project_id}/manpower_logs`, {
        companyId,
        query: logQuery("manpower_logs", start, end, status),
      });
      const rows = r.items.map(compactManpower);
      return {
        project_id,
        start_date: start,
        end_date: end,
        count: rows.length,
        truncated: r.truncated,
        totals: manpowerTotals(rows),
        items: detail === "full" ? r.items : rows,
      };
    },
  );
}
