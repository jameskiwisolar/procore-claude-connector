import type { McpServer } from "@modelcontextprotocol/server";
import { registerCoreTools } from "./core";
import { registerPmTools } from "./pm";
import { registerFinancialTools } from "./financials";
import { registerFieldTools } from "./field";
import { registerPeopleDocsTools } from "./people-docs";
import { registerRawTool } from "./raw";

export const SERVER_INSTRUCTIONS = `Kiwi Solar's read-only Procore connector. Every call runs as the signed-in person, with their own Procore permissions — if something returns "doesn't have permission", that person's Procore role doesn't include it.

How Procore data is organised: company → project → items (RFIs, submittals, budget, commitments, change orders, daily logs, directory, documents).
- Start with procore_find_project whenever the user names a project (e.g. "Waitoki" or project number "805"); it returns the project_id you need for everything else.
- company_id is optional when only one company is enabled; otherwise get it from procore_list_companies (Kiwi Solar Limited is usually the one).
- All money is NZD. Dates are ISO (YYYY-MM-DD). Daily log and manpower dates are inclusive ranges.
- List tools return compact summaries; pass detail:"full" only when you need raw fields.
- Nothing here can create, change or delete Procore data. For anything not covered, use procore_api_get (GET only).`;

export function registerTools(server: McpServer): void {
  registerCoreTools(server);
  registerPmTools(server);
  registerFinancialTools(server);
  registerFieldTools(server);
  registerPeopleDocsTools(server);
  registerRawTool(server);
}
