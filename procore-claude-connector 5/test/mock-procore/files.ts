/** Generate real sample files (PDF, DOCX, XLSX, PNG, TXT) for the mock Procore storage. */
import writeXlsxFile from "write-excel-file/node";
import { Document, Packer, Paragraph, TextRun } from "docx";

/** A minimal but valid multi-page PDF with real text, built by hand (correct xref offsets). */
export function makePdf(pages: string[][]): Buffer {
  const objs: string[] = [];
  const n = pages.length;
  // 1 catalog, 2 pages, 3 font, then per page: page obj + content obj
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((lines, i) => {
    const content = lines
      .map((l, j) => `BT /F1 12 Tf 72 ${720 - j * 18} Td (${l.replace(/[()\\]/g, (c) => "\\" + c)}) Tj ET`)
      .join("\n");
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** 1x1 transparent PNG. */
export const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);

export async function makeSampleFiles(): Promise<Record<string, { body: Buffer; type: string; name: string }>> {
  const pdf = makePdf([
    ["Request for Proposal - Waitoki Solar Farm", "Section 1: Project overview", "Capacity: 32 MWp DC"],
    ["Section 2: Programme", "Practical completion: 31 December 2027", ...Array.from({ length: 30 }, (_, i) => `Milestone ${i + 1}: block ${i + 1} mechanical completion`)],
    ["Section 3: Retention", "Retention: 5 percent, released at practical completion"],
  ]);
  const xlsx = await writeXlsxFile([
    {
      sheet: "Pricing",
      data: [
        [{ value: "Item" }, { value: "Description" }, { value: "Amount NZD" }],
        [{ value: "1.1" }, { value: "Piling" }, { value: 850000, type: Number }],
        [{ value: "1.2" }, { value: "PV modules" }, { value: 1200000, type: Number }],
      ],
    },
    { sheet: "Exclusions", data: [[{ value: "Excluded: grid connection fees" }]] },
  ]).toBuffer();
  const docx = await Packer.toBuffer(
    new Document({
      sections: [
        {
          children: [
            new Paragraph({ children: [new TextRun("Subcontract Agreement - Northland Piling Ltd")] }),
            new Paragraph({ children: [new TextRun("Clause 14: Retention of 10 percent is held until practical completion.")] }),
          ],
        },
      ],
    }),
  );
  return {
    "rfp.pdf": { body: pdf, type: "application/pdf", name: "RFP - Waitoki Solar Farm.pdf" },
    "pricing.xlsx": { body: xlsx, type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", name: "Tender Pricing Schedule.xlsx" },
    "subcontract.docx": { body: Buffer.from(docx), type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", name: "Piling Subcontract.docx" },
    "photo.png": { body: PNG_1PX, type: "image/png", name: "site-photo.png" },
    "notes.txt": { body: Buffer.from("Site notes: " + "concrete pour ".repeat(5000)), type: "text/plain", name: "notes.txt" },
    "drawing.dwg": { body: Buffer.from([0x41, 0x43, 0x31, 0x30, 0x33, 0x32, 0x00, 0x00, 0x01]), type: "application/octet-stream", name: "E-201.dwg" },
  };
}
