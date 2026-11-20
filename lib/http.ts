/** Small HTTP helpers shared by the OAuth and discovery routes. */

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...extra },
  });
}

/** RFC 6749 §5.2 style error. */
export function oauthError(error: string, description?: string, status = 400): Response {
  return json(
    description ? { error, error_description: description } : { error },
    status,
    { "Cache-Control": "no-store", Pragma: "no-cache" },
  );
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
}

/** Parse a form-encoded or JSON body into a flat string record. */
export async function readParams(req: Request): Promise<Record<string, string>> {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  const text = await req.text();
  if (text.length > 64_000) return {};
  if (ct.includes("application/json")) {
    try {
      const obj = JSON.parse(text);
      if (!obj || typeof obj !== "object") return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) if (typeof v === "string") out[k] = v;
      return out;
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Plain, friendly HTML page for OAuth errors. `message` is escaped. */
export function htmlPage(opts: { title: string; message: string; status?: number; retryHref?: string; retryLabel?: string; detail?: string }): Response {
  const retry = opts.retryHref
    ? `<p><a class="btn" href="${esc(opts.retryHref)}">${esc(opts.retryLabel ?? "Try again")}</a></p>`
    : `<p>Close this window and click <strong>Connect</strong> on the Procore connector in Claude to try again.</p>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(opts.title)} · Kiwi Solar Procore Connector</title>
<style>
:root{--bg:#f6f8f5;--fg:#17201a;--muted:#5b665e;--card:#fff;--accent:#2f7d32;--border:#dfe5df}
@media (prefers-color-scheme:dark){:root{--bg:#121613;--fg:#e9eee9;--muted:#9aa59c;--card:#1b211c;--accent:#6cc070;--border:#2b332c}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:560px;margin:10vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:28px}
h1{font-size:1.35rem;margin:0 0 12px}p{color:var(--muted)}
.btn{display:inline-block;background:var(--accent);color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none}
code{font-size:.9em}
</style></head>
<body><main><div class="card">
<h1>${esc(opts.title)}</h1>
<p>${esc(opts.message)}</p>
${opts.detail ? `<p><code>${esc(opts.detail)}</code></p>` : ""}
${retry}
</div></main></body></html>`;
  return new Response(html, {
    status: opts.status ?? 400,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
