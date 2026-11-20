/**
 * Audit logging. One JSON line per event in Vercel's function logs.
 * NEVER pass tokens, codes, secrets or raw Procore responses to this.
 */
type Fields = Record<string, string | number | boolean | null | undefined>;

const FORBIDDEN = /token|secret|code_verifier|^code$|authorization|password/i;

export function audit(event: string, fields: Fields = {}): void {
  if (process.env.NODE_ENV === "test" && process.env.AUDIT_LOGS !== "true") return;
  const clean: Fields = {};
  for (const [k, v] of Object.entries(fields)) if (!FORBIDDEN.test(k)) clean[k] = v;
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...clean }));
}
