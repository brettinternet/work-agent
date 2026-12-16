import { describe, expect, mock, test } from "bun:test";
import { validateImageSignature } from "../src/image-signature.ts";
import { extractPdfContent, extractPdfText, PDF_LIMITS, PdfExtractionError } from "../src/pdf.ts";
import { buildTestPdf } from "./pdf-fixtures.ts";

describe("PDF extraction and rasterization fallback", () => {
  test("takes the text-extraction fast path without rasterizing text-bearing PDFs", async () => {
    const renderPage = mock(async () => new Uint8Array());
    const pdf = buildTestPdf(["Hello architecture", "Second page"], { title: "Design Doc" });

    const result = await extractPdfContent(pdf, { renderPage });
    expect(result.kind).toBe("text");
    expect(renderPage).not.toHaveBeenCalled();
    if (result.kind === "text") {
      expect(result.title).toBe("Design Doc");
      expect(result.totalPages).toBe(2);
      expect(result.extractedPages).toBe(2);
      expect(result.truncated).toBe(false);
      expect(result.text).toContain("Hello architecture");
      expect(result.text).toContain("Second page");
    }
  });

  test("rasterizes scanned/image-only PDFs to bounded PNGs and enforces the page cap", async () => {
    const scanned = buildTestPdf(["", "", "", "", "", ""], {
      title: "Scanned Invoice",
      fillRgb: [0.95, 0.96, 0.98],
    });

    const result = await extractPdfContent(scanned);
    expect(result.kind).toBe("images");
    if (result.kind === "images") {
      expect(result.title).toBe("Scanned Invoice");
      expect(result.totalPages).toBe(6);
      expect(result.renderedPages).toBe(PDF_LIMITS.maxRasterPages);
      expect(result.omittedPages).toBe(6 - PDF_LIMITS.maxRasterPages);
      expect(result.truncated).toBe(true);
      expect(result.pages).toHaveLength(PDF_LIMITS.maxRasterPages);
      for (const [index, page] of result.pages.entries()) {
        expect(page.pageNumber).toBe(index + 1);
        expect(page.mediaType).toBe("image/png");
        expect(page.width).toBeLessThanOrEqual(PDF_LIMITS.maxRasterDimension);
        expect(page.height).toBeLessThanOrEqual(PDF_LIMITS.maxRasterDimension);
        expect(page.width * page.height).toBeLessThanOrEqual(PDF_LIMITS.maxRasterPixels);
        expect(() => validateImageSignature(page.data, "image/png")).not.toThrow();
      }
    }
  });

  test("clamps oversized page dimensions and enforces raster byte budgets", async () => {
    const hugePagePdf = buildTestPdf(["", ""], {
      pageSize: [3000, 2000],
      fillRgb: [0.2, 0.4, 0.6],
    });

    const clamped = await extractPdfContent(hugePagePdf, {
      maxRasterDimension: 800,
      maxRasterPixels: 400_000,
    });
    expect(clamped.kind).toBe("images");
    if (clamped.kind === "images") {
      expect(clamped.pages).toHaveLength(2);
      const first = clamped.pages[0]!;
      expect(Math.max(first.width, first.height)).toBeLessThanOrEqual(800);
      expect(first.width * first.height).toBeLessThanOrEqual(400_000);
      expect(() => validateImageSignature(first.data, "image/png")).not.toThrow();

      // Byte cap that fits only the first page stops cleanly and marks remaining pages omitted.
      const singlePageBudget = await extractPdfContent(hugePagePdf, {
        maxRasterDimension: 800,
        maxRasterPixels: 400_000,
        maxRasterBytes: first.data.byteLength + 10,
      });
      expect(singlePageBudget.kind).toBe("images");
      if (singlePageBudget.kind === "images") {
        expect(singlePageBudget.renderedPages).toBe(1);
        expect(singlePageBudget.omittedPages).toBe(1);
        expect(singlePageBudget.truncated).toBe(true);
      }

      // Byte cap smaller than page 1 fails cleanly with an oversized error.
      await expect(
        extractPdfContent(hugePagePdf, {
          maxRasterDimension: 800,
          maxRasterPixels: 400_000,
          maxRasterBytes: Math.max(1_024, Math.floor(first.data.byteLength / 2)),
        }),
      ).rejects.toMatchObject({ name: "PdfExtractionError", code: "oversized" });
    }
  });

  test("honors timeout and AbortSignal during rasterization", async () => {
    const scanned = buildTestPdf([""]);

    // Pre-aborted signal fails immediately with timeout.
    const preAborted = new AbortController();
    preAborted.abort(new Error("cancelled"));
    await expect(extractPdfContent(scanned, { signal: preAborted.signal })).rejects.toMatchObject({
      name: "PdfExtractionError",
      code: "timeout",
    });

    // Timeout during slow page rendering aborts promptly.
    await expect(
      extractPdfContent(scanned, {
        timeoutMs: 25,
        renderPage: () => new Promise<Uint8Array>(() => {}),
      }),
    ).rejects.toMatchObject({ name: "PdfExtractionError", code: "timeout" });

    // Caller abort during slow page rendering aborts promptly.
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("caller_abort")), 15);
    await expect(
      extractPdfContent(scanned, {
        timeoutMs: 5_000,
        signal: controller.signal,
        renderPage: () => new Promise<Uint8Array>(() => {}),
      }),
    ).rejects.toMatchObject({ name: "PdfExtractionError", code: "timeout" });
  });

  test("preserves clean failures for oversized, corrupt, encrypted, and text-only empty PDFs", async () => {
    const oversized = new Uint8Array(PDF_LIMITS.maxBytes + 1);
    oversized.set(Buffer.from("%PDF-1.4\n", "latin1"));
    await expect(extractPdfContent(oversized)).rejects.toMatchObject({
      name: "PdfExtractionError",
      code: "oversized",
    });

    await expect(
      extractPdfContent(Buffer.from("%PDF-1.4\ngarbage", "latin1")),
    ).rejects.toMatchObject({
      name: "PdfExtractionError",
      code: "corrupt",
    });

    await expect(
      extractPdfContent(buildTestPdf(["Secret"], { encrypted: true })),
    ).rejects.toMatchObject({
      name: "PdfExtractionError",
      code: "encrypted",
    });

    // Text-only helper still rejects image-only PDFs with code "empty".
    await expect(extractPdfText(buildTestPdf([""]))).rejects.toBeInstanceOf(PdfExtractionError);
    await expect(extractPdfText(buildTestPdf([""]))).rejects.toMatchObject({ code: "empty" });
  });
});
