import { describe, expect, test } from "bun:test";
import { truncateHead } from "../src/text-format.ts";

describe("truncateHead", () => {
  test("preserves a UTF-8-safe partial line at the byte boundary", () => {
    const result = truncateHead("alpha\n你好world", { maxLines: 10, maxBytes: 12 });

    expect(result).toMatchObject({
      truncated: true,
      truncatedBy: "bytes",
      lastLinePartial: true,
      content: "alpha\n你好",
      outputLines: 2,
      outputBytes: 12,
    });
  });

  test("does not include a partial line when no bytes remain", () => {
    const result = truncateHead("alpha\nbeta", { maxLines: 10, maxBytes: 5 });

    expect(result).toMatchObject({
      truncated: true,
      truncatedBy: "bytes",
      lastLinePartial: false,
      content: "alpha",
      outputLines: 1,
      outputBytes: 5,
    });
  });
});
