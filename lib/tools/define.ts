/** Shared plumbing for tool definitions: annotations, audit logging, errors, output size cap. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getConfig } from "../config";
import { ProcoreApiError, ReauthRequired, assertCompanyAllowed, type Session } from "../procore";
import { audit } from "../log";
import { FileReadError } from "../files";
import { DraftsDisabled } from "../procore-drafts";
import { WriteRefused } from "../procore-write";

export const MAX_OUTPUT_CHARS = 60_000;

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** Procore IDs: accept "123" or 123. */
export const idSchema = z.union([z.string().regex(/^\d+$/, "must be a numeric Procore ID"), z.number().int().positive()]);

export const companyIdSchema = idSchema
  .optional()
  .describe("Procore company ID. Get it from procore_list_companies (Kiwi Solar Limited is usually the one you want). Optional when only one company is enabled.");

export const projectIdSchema = idSchema.describe("Procore project ID. Get it from procore_find_project.");

export const detailSchema = z
  .enum(["compact", "full"])
  .optional()
  .describe('"compact" (default) returns the useful fields only; "full" returns the raw Procore objects.');

export const pageSchema = z.number().int().min(1).optional().describe("Page number (100 items per page). Defaults to 1.");

export class ToolInputError extends Error {}

/** Return this from a tool to send MCP content blocks as-is (e.g. an image). */
export class RawContent {
  constructor(readonly content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>) {}
}

/** Resolve the company to use: explicit input, or the single allowed company. */
export function resolveCompanyId(input: string | number | undefined): string {
  if (input !== undefined && input !== null && String(input) !== "") {
    assertCompanyAllowed(input);
    return String(input);
  }
  const allowed = getConfig().allowedCompanyIds;
  if (allowed.length === 1) return allowed[0];
  throw new ToolInputError("company_id is required. Call procore_list_companies to find it (Kiwi Solar Limited is usually the one you want).");
}

export function sessionFrom(ctx: unknown): Session {
  const s = (ctx as { http?: { authInfo?: { extra?: { session?: Session } } } })?.http?.authInfo?.extra?.session;
  if (!s) throw new ReauthRequired();
  return s;
}

/** Serialise a result, keeping it under MAX_OUTPUT_CHARS and saying so when trimmed. */
export function fitOutput(result: unknown): string {
  let text = JSON.stringify(result);
  if (text.length <= MAX_OUTPUT_CHARS) return text;

  if (result && typeof result === "object" && !Array.isArray(result)) {
    const obj = { ...(result as Record<string, unknown>) };
    const key = ["items", "rows", "files", "folders", "logs", "results", "data"].find((k) => Array.isArray(obj[k]));
    if (key) {
      const arr = obj[key] as unknown[];
      let lo = 0;
      let hi = arr.length;
      // binary search the largest prefix that fits
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const trial = JSON.stringify({ ...obj, [key]: arr.slice(0, mid), output_truncated: true });
        if (trial.length <= MAX_OUTPUT_CHARS - 300) lo = mid;
        else hi = mid - 1;
      }
      obj[key] = arr.slice(0, lo);
      obj.output_truncated = true;
      obj.output_note = `Output trimmed to ${lo} of ${arr.length} ${key} to fit the size limit. Use a narrower filter, a later page, or ask for a specific item.`;
      text = JSON.stringify(obj);
      if (text.length <= MAX_OUTPUT_CHARS) return text;
    }
  }
  return (
    text.slice(0, MAX_OUTPUT_CHARS - 200) +
    `\n…[output truncated at ${MAX_OUTPUT_CHARS} characters — use detail:"compact", a filter, or a narrower request]`
  );
}

type Shape = z.ZodRawShape;

export function defineTool<S extends Shape>(
  server: McpServer,
  name: string,
  config: { title: string; description: string; input: S; annotations?: Partial<typeof READ_ONLY> | Record<string, boolean> },
  run: (args: z.infer<z.ZodObject<S>>, session: Session) => Promise<unknown>,
): void {
  server.registerTool(
    name,
    {
      title: config.title,
      description: config.description,
      inputSchema: z.object(config.input),
      annotations: { title: config.title, ...READ_ONLY, ...config.annotations },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (async (args: any, ctx: unknown) => {
      const started = Date.now();
      const session = sessionFrom(ctx);
      const ids = {
        company_id: args?.company_id != null ? String(args.company_id) : undefined,
        project_id: args?.project_id != null ? String(args.project_id) : undefined,
      };
      try {
        const result = await run(args, session);
        audit("tool", { user: session.user.email, tool: name, ...ids, status: "ok", ms: Date.now() - started });
        if (result instanceof RawContent) return { content: result.content };
        return { content: [{ type: "text" as const, text: fitOutput(result) }] };
      } catch (e) {
        let status: string | number = "error";
        let message = "Something went wrong calling Procore.";
        if (e instanceof ReauthRequired) {
          status = 401;
          message = "Your Procore sign-in has expired. Reconnect the Procore connector in Claude.";
        } else if (e instanceof ProcoreApiError) {
          status = e.status;
          message = e.message;
        } else if (e instanceof ToolInputError || e instanceof FileReadError || e instanceof DraftsDisabled || e instanceof WriteRefused) {
          status = "input";
          message = e.message;
        } else {
          console.error(`[tool ${name}]`, e instanceof Error ? e.message : e);
        }
        audit("tool", { user: session.user.email, tool: name, ...ids, status, ms: Date.now() - started });
        return { content: [{ type: "text" as const, text: message }], isError: true };
      }
    }) as never,
  );
}
