import type { McpServer } from "@modelcontextprotocol/server";
import { registerCoreTools } from "./core";
import { registerPmTools } from "./pm";
import { registerFinancialTools } from "./financials";
import { registerFieldTools } from "./field";
import { registerPeopleDocsTools } from "./people-docs";
import { registerRawTool } from "./raw";
import { registerCatalogTool } from "./catalog";
import { registerReadFileTool } from "./read-file";

export const SERVER_INSTRUCTIONS = `Kiwi Solar's read-only Procore connector. Every call runs as the signed-in person, with their own Procore permissions — if something returns "doesn't have permission", that person's Procore role doesn't include it.

How Procore data is organised: company → project → items (RFIs, submittals, budget, commitments, change orders, daily logs, directory, documents).
- Start with procore_find_project whenever the user names a project (e.g. "Waitoki" or project number "805"); it returns the project_id you need for everything else.
- company_id is optional when only one company is enabled; otherwise get it from procore_list_companies (Kiwi Solar Limited is usually the one).
- All money is NZD. Dates are ISO (YYYY-MM-DD). Daily log and manpower dates are inclusive ranges.
- List tools return compact summaries; pass detail:"full" only when you need raw fields.
- Everything else Procore can read is reachable too: procore_search_api finds the endpoint (prime contracts and owner invoices, change events, punch list, observations, inspections, incidents, schedule, meetings, drawings, specs, photos, timesheets, correspondence, bidding…), then procore_api_get calls it.
- To read what is inside a document or attachment (PDF, Word, Excel, text, images), use procore_read_file with a file_id from procore_list_documents or an attachment url from any other tool.
- Nothing here can create, change or delete Procore data.`;

export function registerTools(server: McpServer): void {
  registerCoreTools(server);
  registerPmTools(server);
  registerFinancialTools(server);
  registerFieldTools(server);
  registerPeopleDocsTools(server);
  registerRawTool(server);
  registerCatalogTool(server);
  registerReadFileTool(server);
}
