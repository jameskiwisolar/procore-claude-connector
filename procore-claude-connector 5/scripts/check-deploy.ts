/**
 * Post-deploy check:  npm run check-deploy -- https://procore-mcp.kiwisolar.co.nz
 * Verifies discovery metadata, the 401 challenge on /mcp, and that dynamic
 * client registration accepts Claude's callback and refuses others.
 */
const base = (process.argv[2] ?? "").replace(/\/$/, "");
if (!base.startsWith("https://") && !base.startsWith("http://localhost")) {
  console.error("Usage: npm run check-deploy -- https://your-domain");
  process.exit(2);
}
let failed = 0;
const check = (ok: boolean, label: string, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  (${extra})` : ""}`);
  if (!ok) failed++;
};

(async () => {
  const pr = await fetch(`${base}/.well-known/oauth-protected-resource`).then((r) => r.json()).catch(() => null);
  check(pr?.resource === `${base}/mcp`, "protected resource metadata: resource", pr?.resource);
  check(pr?.authorization_servers?.[0] === base, "protected resource metadata: authorization_servers", pr?.authorization_servers?.[0]);

  const as = await fetch(`${base}/.well-known/oauth-authorization-server`).then((r) => r.json()).catch(() => null);
  check(as?.issuer === base, "auth server metadata: issuer", as?.issuer);
  check(as?.code_challenge_methods_supported?.includes("S256"), "auth server metadata: S256 PKCE");

  const mcp = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const www = mcp.headers.get("www-authenticate") ?? "";
  check(mcp.status === 401, "/mcp without token → 401", String(mcp.status));
  check(www.includes(`resource_metadata="${base}/.well-known/oauth-protected-resource"`), "/mcp WWW-Authenticate resource_metadata");

  const reg = (uri: string) =>
    fetch(`${base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [uri] }) });
  check((await reg("https://claude.ai/api/mcp/auth_callback")).status === 201, "register Claude callback → 201");
  check((await reg("https://evil.example.com/cb")).status === 400, "register unknown callback → 400");

  const home = await fetch(`${base}/`);
  check(home.ok, "status page");

  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed. Next: add the connector in Claude and sign in.");
  process.exit(failed ? 1 : 0);
})();
