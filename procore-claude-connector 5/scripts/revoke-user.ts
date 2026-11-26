/**
 * Revoke (or restore) a person's connector access immediately. Requires the
 * optional Redis hardening (ENABLE_REDIS_HARDENING=true on Vercel).
 *
 *   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... npm run revoke-user -- someone@kiwisolar.co.nz
 *   ... npm run revoke-user -- someone@kiwisolar.co.nz --undo
 */
const email = process.argv[2]?.toLowerCase();
const undo = process.argv.includes("--undo");
const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
if (!email?.includes("@") || !url || !token) {
  console.error("Usage: UPSTASH_REDIS_REST_URL=… UPSTASH_REDIS_REST_TOKEN=… npm run revoke-user -- name@kiwisolar.co.nz [--undo]");
  process.exit(2);
}
const cmd = undo ? ["DEL", `revoked:${email}`] : ["SET", `revoked:${email}`, String(Math.floor(Date.now() / 1000))];
fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd) })
  .then(async (r) => {
    if (!r.ok) throw new Error(`Redis returned ${r.status}`);
    console.log(undo ? `Restored access for ${email}.` : `Revoked ${email}. Their current tokens stop working on their next request.`);
  })
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
