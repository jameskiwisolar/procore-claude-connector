import { describe, it, expect } from "vitest";
import { detectKind, parsePages, isProcoreHost, isAllowedDownloadHost } from "@/lib/files";
import { makePdf, PNG_1PX } from "../mock-procore/files";

describe("file helpers", () => {
  it("detects types by content first", () => {
    expect(detectKind(makePdf([["x"]]), "misnamed.txt").kind).toBe("pdf");
    expect(detectKind(PNG_1PX, "x").kind).toBe("image");
    expect(detectKind(Buffer.from("a,b\n1,2"), "data.csv").kind).toBe("text");
    expect(detectKind(Buffer.from("<html><p>x</p></html>"), "page.html").kind).toBe("html");
    expect(detectKind(Buffer.from([0x41, 0x43, 0x31, 0x30, 0x00, 0x01]), "E-201.dwg").kind).toBe("unsupported");
  });
  it("parses page specs", () => {
    expect(parsePages(undefined, 3)).toEqual([1, 2, 3]);
    expect(parsePages("2-4", 10)).toEqual([2, 3, 4]);
    expect(parsePages("5,1,3-3", 10)).toEqual([1, 3, 5]);
    expect(parsePages("8-20", 10)).toEqual([8, 9, 10]);
    expect(() => parsePages("abc", 10)).toThrow();
  });
  it("only sends the Procore token to Procore hosts", () => {
    expect(isProcoreHost(new URL("https://storage.procore.com/api/v5/files/x"))).toBe(true);
    expect(isProcoreHost(new URL("https://evilprocore.com/x"))).toBe(false);
    expect(isProcoreHost(new URL("https://procore.com.evil.com/x"))).toBe(false);
    expect(isProcoreHost(new URL("https://bucket.s3.amazonaws.com/x"))).toBe(false);
  });
  it("allows S3/CloudFront only as a redirect target", () => {
    expect(isAllowedDownloadHost(new URL("https://bucket.s3.amazonaws.com/x"), false)).toBe(false);
    expect(isAllowedDownloadHost(new URL("https://bucket.s3.amazonaws.com/x"), true)).toBe(true);
    expect(isAllowedDownloadHost(new URL("https://evil.example.com/x"), true)).toBe(false);
  });
});
