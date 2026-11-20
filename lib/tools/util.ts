/** Helpers for shaping compact tool output. */
import { getConfig } from "../config";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Procore returns money as strings — turn into numbers (NZD). */
export function money(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[,$\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export function nameOf(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const o = v as Obj;
    return o.name ?? o.login ?? o.title ?? null;
  }
  return null;
}

export function names(v: unknown): string[] {
  return Array.isArray(v) ? v.map(nameOf).filter((x): x is string => !!x) : [];
}

/** Remove null/undefined/empty-string/empty-array values to keep output small. */
export function clean<T extends Obj>(o: T): Partial<T> {
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

/** Today's date in New Zealand as YYYY-MM-DD. */
export function todayNZ(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" }).format(new Date());
}

export function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.parse(fromIso.slice(0, 10) + "T00:00:00Z");
  const b = Date.parse(toIso.slice(0, 10) + "T00:00:00Z");
  return Math.round((b - a) / 86_400_000);
}

export function daysOverdue(dueDate: unknown, isOpen: boolean): number | null {
  if (!isOpen || typeof dueDate !== "string" || !dueDate) return null;
  const d = daysBetween(dueDate, todayNZ());
  return d > 0 ? d : null;
}

/** Best-effort "open in Procore" web link. */
export function webLink(projectId: string | number, path: string): string {
  return `${getConfig().procoreWebBase}/${projectId}/project/${path}`;
}

export function attachmentsOf(v: unknown): { name: string; url?: string }[] {
  if (!Array.isArray(v)) return [];
  return v.map((a: Obj) => clean({ name: a.name ?? a.filename, url: a.url }) as { name: string; url?: string });
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
