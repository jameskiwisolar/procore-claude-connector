/** procore_read_file: let Claude read the contents of documents and attachments. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { procoreGet } from "../procore";
import { downloadProcoreFile, extractContent } from "../files";
import { defineTool, companyIdSchema, idSchema, resolveCompanyId, ToolInputError, RawContent } from "./define";
import { nameOf } from "./util";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const DEFAULT_CHARS = 50_000;

export function registerReadFileTool(server: McpServer) {
  defineTool(
    server,
    "procore_read_file",
    {
      title: "Read a Procore file",
      description:
        "Read the contents of a file stored in Procore: PDF (text by page), Word .docx, Excel .xlsx (every sheet as rows), text/CSV/JSON/XML/HTML, and images (PNG/JPEG/GIF/WEBP, shown to you as an image). Give either file_id (a file in the Documents tool — get it from procore_list_documents) or url (an attachment or file download URL returned by any other Procore tool, e.g. the attachments on procore_get_rfi or procore_get_submittal). Long documents come back in parts: for PDFs ask for more with pages (e.g. \"11-20\"), for other files use offset. Scanned PDFs and drawings may contain little text.",
      input: {
        company_id: companyIdSchema,
        project_id: idSchema.optional().describe("Procore project ID. Required with file_id."),
        file_id: idSchema.optional().describe("Documents-tool file ID from procore_list_documents."),
        url: z.string().url().max(2000).optional().describe("A Procore download URL from another tool's output (attachments, file versions)."),
        name: z.string().max(200).optional().describe("File name, if known — helps detect the type when using url."),
        version: z.number().int().positive().optional().describe("With file_id: which version to read. Default the latest."),
        pages: z.string().max(50).optional().describe('PDF pages to read, e.g. "1-10", "4", "2,5,9-12". Default: from page 1 until the size limit.'),
        sheet: z.string().max(100).optional().describe("Excel: one sheet name or number. Default all sheets."),
        offset: z.number().int().min(0).optional().describe("Character offset to continue a long non-PDF document from (use next_offset from the previous call)."),
        max_chars: z.number().int().min(1000).max(55_000).optional().describe("Max characters of text to return (default 50,000)."),
      },
    },
    async ({ company_id, project_id, file_id, url, name, version, pages, sheet, offset, max_chars }, session) => {
      if (!file_id && !url) throw new ToolInputError("Give either file_id (from procore_list_documents) or url (an attachment/download URL from another Procore tool).");
      const companyId = resolveCompanyId(company_id);
      const budget = max_chars ?? DEFAULT_CHARS;

      let downloadUrl = url;
      let fileName = name;
      let meta: Obj = {};
      if (file_id) {
        if (!project_id) throw new ToolInputError("project_id is required with file_id.");
        const r = await procoreGet<Obj>(session, `/rest/v1.0/files/${file_id}`, { companyId, query: { project_id }, paginate: false });
        const versions: Obj[] = r.data.file_versions ?? [];
        const v = version ? versions.find((x) => x.number === version) : versions.reduce((a: Obj | null, x) => (!a || (x.number ?? 0) > (a.number ?? 0) ? x : a), null);
        if (!v) throw new ToolInputError(version ? `Version ${version} not found. Versions: ${versions.map((x) => x.number).join(", ")}` : "That file has no versions to read.");
        downloadUrl = v.url ?? v.prostore_file?.url;
        if (!downloadUrl) throw new ToolInputError("Procore didn't provide a download link for that file.");
        fileName = fileName ?? r.data.name ?? v.prostore_file?.filename;
        meta = { file_id: r.data.id, path: r.data.name_with_path, version: v.number, uploaded_by: nameOf(v.created_by), uploaded_at: v.created_at };
      }

      const file = await downloadProcoreFile(session, downloadUrl!);
      fileName = fileName ?? file.filename;
      const ex = await extractContent(file, fileName, { pages, sheet, budget });

      const header: Obj = {
        name: fileName,
        ...meta,
        type: ex.kind,
        size_bytes: file.bytes.length,
        pages_total: ex.pages_total,
        pages_read: ex.pages_read,
        next_pages: ex.next_pages,
        sheets: ex.sheets,
        note: ex.note,
      };

      if (ex.image) {
        return new RawContent([
          { type: "text", text: JSON.stringify(header) },
          { type: "image", data: ex.image.data, mimeType: ex.image.mimeType },
        ]);
      }

      let text = ex.text ?? "";
      if (ex.kind !== "pdf") {
        const start = Math.min(offset ?? 0, text.length);
        const end = Math.min(text.length, start + budget);
        header.chars_total = text.length;
        if (start > 0 || end < text.length) header.chars_returned = `${start}-${end}`;
        if (end < text.length) header.next_offset = end;
        text = text.slice(start, end);
      }
      for (const k of Object.keys(header)) if (header[k] === undefined) delete header[k];
      return new RawContent([
        { type: "text", text: JSON.stringify(header) },
        ...(text ? [{ type: "text" as const, text }] : []),
      ]);
    },
  );
}
