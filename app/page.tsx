import { ENDPOINTS } from "@/lib/config";

export const dynamic = "force-dynamic";

function connectorUrl(): string {
  const base = process.env.PUBLIC_BASE_URL?.replace(/\/$/, "") ?? "https://<this-site>";
  return base + ENDPOINTS.mcp;
}

export default function Home() {
  const url = connectorUrl();
  const drafts = process.env.ENABLE_DRAFTS?.trim().toLowerCase() === "true";
  return (
    <main>
      <header>
        <div className="logo" aria-hidden>KS</div>
        <h1>Procore Connector for Claude</h1>
      </header>
      <p>Kiwi Solar&apos;s connector that lets Claude read our Procore data (projects, RFIs, submittals, budgets, commitments, change orders, daily logs, directory and documents){drafts ? " and prepare draft RFIs, subcontracts, POs, change orders and direct costs for you to finish in Procore" : ""}.</p>

      <div className="pills">
        <span className="pill">
          {drafts ? "Reads Procore, and can only create drafts that you review and submit in Procore" : "Read-only: it can't change anything in Procore"}
        </span>
        <span className="pill">You sign in with your own Procore login</span>
        <span className="pill">You only see what your Procore permissions allow</span>
        <span className="pill">@kiwisolar.co.nz accounts only</span>
      </div>

      <div className="card">
        <strong>Connector URL</strong>
        <p style={{ margin: "6px 0 10px" }}>Paste this into Claude when adding the connector:</p>
        <code className="url">{url}</code>
      </div>

      <h2>Setting it up (staff)</h2>
      <ol>
        <li>In Claude, open <strong>Settings → Connectors</strong>.</li>
        <li>
          If you&apos;re on the Kiwi Solar Team plan, find <strong>Procore (Kiwi Solar)</strong> in the list and click <strong>Connect</strong>.
          If it isn&apos;t listed, click <strong>Add custom connector</strong>, name it &ldquo;Procore (Kiwi Solar)&rdquo; and paste the URL above.
        </li>
        <li>Sign in to Procore with <strong>your own</strong> Kiwi Solar Procore account when asked.</li>
        <li>
          In a chat, turn the connector on from the tools menu and ask something like{" "}
          <em>&ldquo;What RFIs are open on Waitoki and whose court are they in?&rdquo;</em>
        </li>
      </ol>

      <h2>Good to know</h2>
      <ul>
        <li>Everything Claude reads through this connector is logged against your name in Procore and in our audit log.</li>
        <li>If you lose access to a project in Procore, you lose it here too within about an hour.</li>
        <li>Problems or questions: contact James Hammond.</li>
      </ul>

      <footer>This page shows no Procore data.</footer>
    </main>
  );
}
