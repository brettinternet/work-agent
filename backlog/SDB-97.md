---
id: SDB-97
title: Add rasterized page-image fallback for scanned and image-only PDFs
status: in-progress
priority: medium
labels: [multimedia, slack, web]
created: 2026-12-16T18:27:29Z
updated: 2026-12-16T18:32:50Z
---

Currently src/pdf.ts uses unpdf text-layer extraction only and fails with an empty-text error on scanned documents, Figma/Canva exports, or image-only PDFs.

Recommended design:

1. Bounded PDF page rasterization (src/pdf.ts):
    - Keep fast text-layer extraction as the primary path.
    - When extracted text is empty (or below a minimal character threshold for image-only pages), rasterize up to a strict page cap (e.g. first 4 pages) to PNG with bounded DPI/dimensions, byte budget, and timeout (honoring AbortSignal).
    - Continue failing cleanly on encrypted, corrupt, or oversized (>5 MiB) PDFs without partial leaks.

2. Multimodal wiring (src/slack-files.ts, src/web-fetch.ts, src/thread-history-tool.ts):
    - Return rasterized PDF pages as image attachments (Slack uploads / slack_thread_file) or ImageContent blocks alongside an untrusted-content notice (web_fetch), letting the existing createFitImagesExtension / fitDurableInput pipeline resize them to the active model's imageLimits.
    - Respect SLACK_FILE_LIMITS.maxFiles / per-turn image budgets and note when additional pages were omitted.

Affected files: src/pdf.ts, src/slack-files.ts, src/web-fetch.ts, src/thread-history-tool.ts, package.json, README.md, test/pdf-fixtures.ts, test/slack-files.test.ts, test/web-fetch.test.ts.

## Acceptance criteria

- [ ] src/pdf.ts falls back to bounded PNG page rasterization (strict page count, pixel/byte, and timeout caps) when a valid PDF has no extractable text layer.
- [ ] Slack file ingestion, slack_thread_file, and web_fetch return rasterized PDF pages as untrusted-framed image content fitted by the durable image pipeline, noting omitted pages when truncated.
- [ ] Encrypted, corrupt, and oversized PDFs still fail cleanly with actionable warnings, and text-bearing PDFs continue taking the text-extraction fast path.
- [ ] Unit and integration tests cover scanned/image-only PDF rasterization, page caps, timeout/abort handling, and regression cases, and task ci passes.
