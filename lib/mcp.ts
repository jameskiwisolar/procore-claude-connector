/**
 * The /mcp endpoint: bearer-token guard (plan §4.9) around mcp-handler.
 */
import { createMcpHandler } from "mcp-handler";
import { getConfig, ENDPOINTS } from "./config";
import { unseal } from "./crypto";
import { isRevoked } from "./store";
import { registerTools, serverInstructions } from "./tools";
import type { Session } from "./procore";
import { CORS_HEADERS } from "./http";

let cached: { key: string; handler: (req: Request) => Promise<Response> } | null = null;

/** Build (and cache) the MCP handler; rebuilt if the drafts setting changes. */
function mcpHandler(req: Request): Promise<Response> {
  const key = String(getConfig().enableDrafts);
  if (!cached || cached.key !== key) {
    cached = {
      key,
      handler: createMcpHandler(
        (server) => {
          registerTools(server);
        },
        {
          serverInfo: { name: "kiwisolar-procore", version: "1.1.0" },
          instructions: serverInstructions(),
          maxSubscriptions: 0,
          capabilities: { tools: {} },
        },
      ),
    };
  }
  return cached.handler(req);
}

function unauthorized(description: string): Response {
  const base = getConfig().publicBaseUrl;
  return new Response(JSON.stringify({ error: "invalid_token", error_description: description }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer error="invalid_token", error_description="${description}", resource_metadata="${base}${ENDPOINTS.protectedResource}"`,
      ...CORS_HEADERS,
    },
  });
}

export async function handleMcp(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return unauthorized("Missing bearer token");

  let access;
  try {
    access = unseal("access", match[1]);
  } catch {
    return unauthorized("Token is invalid or expired");
  }
  if (await isRevoked(access.user.email, access.iat)) return unauthorized("Access has been revoked");

  const session: Session = { user: access.user, procoreToken: access.procore_token, reauthRequired: false };
  (req as Request & { auth?: unknown }).auth = {
    token: "redacted",
    clientId: access.cid,
    scopes: [],
    expiresAt: access.exp,
    extra: { session },
  };

  const res = await mcpHandler(req);
  if (req.method !== "POST") return res;

  // Buffer the (short, stateless) response so that if Procore said 401 during a
  // tool call we can turn the whole reply into an HTTP 401 — that makes Claude
  // refresh the token instead of showing a tool error.
  const body = await res.text();
  if (session.reauthRequired) return unauthorized("Procore session expired");
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(body, { status: res.status, headers });
}
