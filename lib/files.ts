/**
 * Reading Procore file contents: safe download + text extraction.
 *
 * Downloads only from Procore's own hosts (plus the S3/CloudFront hosts Procore
 * redirects to), never sends the user's Procore token anywhere but *.procore.com,
 * caps size, and turns the file into text Claude can read:
 *   PDF  → text per page (unpdf / pdf.js)
 *   DOCX → text (mammoth)
 *   XLSX → each sheet as tab-separated rows (read-excel-file)
 *   text, CSV, JSON, XML, HTML, Markdown → text
 *   PNG / JPEG / GIF / WEBP → passed to Claude as an image
 */
import { getConfig } from "./config";
import { ProcoreApiError, ReauthRequired, type Session } from "./procore";

export const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export class FileReadError extends Error {}

function configuredHosts(): string[] {
  const cfg = getConfig();
  const extra = (process.env.PROCORE_FILE_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return [new URL(cfg.procoreApiBase).host, new URL(cfg.procoreLoginBase).host, ...extra];
}

/** Hosts that may receive the user's Procore bearer token. */
export function isProcoreHost(url: URL): boolean {
  const h = url.hostname.toLowerCase();
  return h === "procore.com" || h.endsWith(".procore.com") || configuredHosts().includes(url.host.toLowerCase());
}

/** Hosts we'll download from at all (Procore, or storage Procore redirects to). */
export function isAllowedDownloadHost(url: URL, viaRedirect: boolean): boolean {
  if (isProcoreHost(url)) return true;
  if (!viaRedirect) return false;
  const h = url.hostname.toLowerCase();
  return h.endsWith(".amazonaws.com") || h.endsWith(".cloudfront.net");
}

function checkUrl(raw: string, viaRedirect: boolean): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new FileReadError("That isn't a valid download URL.");
  }
  const localTestHost = configuredHosts().includes(u.host.toLowerCase());
  if (u.protocol !== "https:" && !(u.protocol === "http:" && localTestHost)) throw new FileReadError("Only https download links are allowed.");
  if (u.username || u.password) throw new FileReadError("That download URL isn't allowed.");
  if (!isAllowedDownloadHost(u, viaRedirect)) {
    throw new FileReadError(`Only files stored in Procore can be read (got ${u.hostname}). Use the download URL Procore gave for the attachment or file.`);
  }
  return u;
}

export interface Downloaded {
  bytes: Buffer;
  contentType: string;
  filename?: string;
}

function filenameFromDisposition(h: string | null): string | undefined {
  if (!h) return undefined;
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(h);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      /* fall through */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(h);
  return plain?.[1];
}

export async function downloadProcoreFile(session: Session, rawUrl: string): Promise<Downloaded> {
  let url = checkUrl(rawUrl, false);
  let res: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const headers: Record<string, string> = { Accept: "*/*" };
    if (isProcoreHost(url)) headers.Authorization = `Bearer ${session.procoreToken}`;
    try {
      res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new FileReadError("Couldn't download the file from Procore — try again.");
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = checkUrl(new URL(res.headers.get("location")!, url).toString(), true);
      continue;
    }
    break;
  }
  res = res!;
  if (res.status >= 300 && res.status < 400) throw new FileReadError("Too many redirects downloading the file.");
  if (res.status === 401 && isProcoreHost(url)) {
    session.reauthRequired = true;
    throw new ReauthRequired();
  }
  if (res.status === 403 || res.status === 404 || res.status === 410) {
    throw new ProcoreApiError(
      res.status,
      "Procore wouldn't serve that file. Download links expire after a while — fetch the item again for a fresh link — or your account may not have access to it.",
    );
  }
  if (!res.ok) throw new ProcoreApiError(res.status, `Procore storage returned HTTP ${res.status}.`);

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    throw new FileReadError(`That file is ${(declared / 1048576).toFixed(1)} MB; the limit for reading is ${MAX_DOWNLOAD_BYTES / 1048576} MB.`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DOWNLOAD_BYTES) {
        await reader.cancel();
        throw new FileReadError(`That file is larger than ${MAX_DOWNLOAD_BYTES / 1048576} MB, the limit for reading.`);
      }
      chunks.push(value);
    }
  }
  return {
    bytes: Buffer.concat(chunks),
    contentType: (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase(),
    filename: filenameFromDisposition(res.headers.get("content-disposition")),
  };
}

// ------------------------------------------------------------------ extraction

export type Kind = "pdf" | "docx" | "xlsx" | "text" | "html" | "image" | "unsupported";

const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const TEXT_EXT = new Set(["txt", "csv", "tsv", "json", "xml", "md", "log", "eml", "ics", "kml", "gpx", "yaml", "yml"]);

export function extOf(name?: string): string {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name ?? "");
  return m ? m[1].toLowerCase() : "";
}

export function detectKind(bytes: Buffer, name?: string, contentType?: string): { kind: Kind; mime?: string } {
  const ext = extOf(name);
  const head = bytes.subarray(0, 8);
  if (head.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf" };
  if (head[0] === 0x89 && head.subarray(1, 4).toString("latin1") === "PNG") return { kind: "image", mime: "image/png" };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { kind: "image", mime: "image/jpeg" };
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return { kind: "image", mime: "image/gif" };
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return { kind: "image", mime: "image/webp" };
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  if (isZip) {
    if (ext === "docx" || ext === "docm" || contentType?.includes("wordprocessingml")) return { kind: "docx" };
    if (ext === "xlsx" || ext === "xlsm" || contentType?.includes("spreadsheetml")) return { kind: "xlsx" };
    // Peek at the zip's entry names.
    const sample = bytes.subarray(0, Math.min(bytes.length, 4096)).toString("latin1");
    if (sample.includes("word/")) return { kind: "docx" };
    if (sample.includes("xl/")) return { kind: "xlsx" };
    return { kind: "unsupported" };
  }
  if (IMAGE_TYPES[ext]) return { kind: "image", mime: IMAGE_TYPES[ext] };
  if (ext === "html" || ext === "htm" || contentType === "text/html") return { kind: "html" };
  if (TEXT_EXT.has(ext) || contentType?.startsWith("text/") || contentType === "application/json" || contentType === "application/xml") {
    return { kind: "text" };
  }
  // Last resort: does it look like UTF-8 text?
  const probe = bytes.subarray(0, 2048);
  if (probe.length && !probe.includes(0) && Buffer.from(probe.toString("utf8"), "utf8").equals(probe)) return { kind: "text" };
  return { kind: "unsupported" };
}

/** Parse "3", "2-5", "1,3,7-9" into a sorted list of page numbers within 1..max. */
export function parsePages(spec: string | undefined, max: number): number[] {
  if (!spec) return Array.from({ length: max }, (_, i) => i + 1);
  const out = new Set<number>();
  for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part);
    if (!m) throw new FileReadError(`Couldn't understand pages "${spec}". Use e.g. "3", "2-5" or "1,4,7-9".`);
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let p = Math.max(1, Math.min(a, b)); p <= Math.min(max, Math.max(a, b)); p++) out.add(p);
  }
  return [...out].sort((x, y) => x - y);
}

export interface Extracted {
  kind: Kind;
  text?: string;
  image?: { data: string; mimeType: string };
  pages_total?: number;
  pages_read?: string;
  next_pages?: string;
  sheets?: string[];
  note?: string;
}

async function extractPdf(bytes: Buffer, pages: string | undefined, budget: number): Promise<Extracted> {
  const { getDocumentProxy } = await import("unpdf");
  let doc;
  try {
    doc = await getDocumentProxy(new Uint8Array(bytes));
  } catch (e) {
    const msg = e instanceof Error ? e.message : "";
    if (/password/i.test(msg)) throw new FileReadError("That PDF is password-protected, so it can't be read.");
    throw new FileReadError("That PDF couldn't be opened (it may be damaged).");
  }
  const wanted = parsePages(pages, doc.numPages);
  const parts: string[] = [];
  let used = 0;
  let last = 0;
  let textChars = 0;
  for (const p of wanted) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    let pageText = "";
    for (const item of tc.items as Array<{ str?: string; hasEOL?: boolean }>) {
      if (typeof item.str !== "string") continue;
      pageText += item.str + (item.hasEOL ? "\n" : " ");
    }
    pageText = pageText.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    textChars += pageText.length;
    const block = `--- Page ${p} ---\n${pageText || "(no text on this page — it may be a drawing or a scan)"}\n`;
    if (used + block.length > budget && parts.length) break;
    parts.push(block);
    used += block.length;
    last = p;
  }
  await (doc as unknown as { destroy?: () => Promise<void> }).destroy?.();
  const remaining = wanted.filter((p) => p > last);
  const read = wanted.filter((p) => p <= last);
  const scanned = read.length > 0 && textChars / read.length < 40;
  return {
    kind: "pdf",
    text: parts.join("\n"),
    pages_total: doc.numPages,
    pages_read: read.length ? `${read[0]}-${read[read.length - 1]}` : undefined,
    next_pages: remaining.length ? `${remaining[0]}-${remaining[remaining.length - 1]}` : undefined,
    note: scanned
      ? "Little or no text was found: this PDF looks like a scan or a drawing, so its contents are mostly images. Open the download link to view it."
      : undefined,
  };
}

async function extractDocx(bytes: Buffer): Promise<Extracted> {
  const mammoth = await import("mammoth");
  try {
    const r = await mammoth.extractRawText({ buffer: bytes });
    return { kind: "docx", text: r.value.replace(/\n{3,}/g, "\n\n").trim() };
  } catch {
    throw new FileReadError("That Word document couldn't be opened (it may be damaged or an old .doc file).");
  }
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).replace(/[\t\r\n]+/g, " ").trim();
}

async function extractXlsx(bytes: Buffer, sheet: string | undefined): Promise<Extracted> {
  const { default: readXlsxFile } = await import("read-excel-file/node");
  let sheets;
  try {
    sheets = await readXlsxFile(bytes);
  } catch {
    throw new FileReadError("That spreadsheet couldn't be opened (only .xlsx is supported, not old .xls).");
  }
  const names = sheets.map((s) => s.sheet);
  let chosen = sheets;
  if (sheet) {
    const want = sheet.trim().toLowerCase();
    chosen = sheets.filter((s, i) => s.sheet.toLowerCase() === want || String(i + 1) === want);
    if (!chosen.length) throw new FileReadError(`No sheet called "${sheet}". Sheets: ${names.join(", ")}`);
  }
  const parts = chosen.map((s) => {
    const rows = (s.data as unknown[][])
      .map((r) => r.map(cellText))
      .map((r) => {
        let end = r.length;
        while (end > 0 && r[end - 1] === "") end--;
        return r.slice(0, end);
      })
      .filter((r) => r.length > 0);
    return `=== Sheet: ${s.sheet} (${rows.length} rows, tab-separated) ===\n${rows.map((r) => r.join("\t")).join("\n")}`;
  });
  return { kind: "xlsx", text: parts.join("\n\n"), sheets: names };
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function extractContent(
  file: Downloaded,
  name: string | undefined,
  opts: { pages?: string; sheet?: string; budget: number },
): Promise<Extracted> {
  const { kind, mime } = detectKind(file.bytes, name ?? file.filename, file.contentType);
  switch (kind) {
    case "pdf":
      return extractPdf(file.bytes, opts.pages, opts.budget);
    case "docx":
      return extractDocx(file.bytes);
    case "xlsx":
      return extractXlsx(file.bytes, opts.sheet);
    case "html":
      return { kind, text: htmlToText(file.bytes.toString("utf8")) };
    case "text":
      return { kind, text: file.bytes.toString("utf8") };
    case "image":
      if (file.bytes.length > MAX_IMAGE_BYTES) {
        return { kind, note: `The image is ${(file.bytes.length / 1048576).toFixed(1)} MB, too large to pass to Claude (limit ${(MAX_IMAGE_BYTES / 1048576).toFixed(1)} MB). Open the download link instead.` };
      }
      return { kind, image: { data: file.bytes.toString("base64"), mimeType: mime! } };
    default: {
      const ext = extOf(name ?? file.filename);
      return {
        kind: "unsupported",
        note: `Can't read ${ext ? `.${ext}` : "this kind of"} file here (readable: PDF, Word .docx, Excel .xlsx, text/CSV/JSON/XML/HTML, and images). Open the download link instead.`,
      };
    }
  }
}
