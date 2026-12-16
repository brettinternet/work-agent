---
id: SDB-98
title: Support HEIC/SVG images and Office documents (.docx, .xlsx, .pptx) in Slack file ingestion
status: in-progress
priority: medium
labels: [multimedia, slack]
created: 2026-12-16T18:27:29Z
updated: 2026-12-16T18:39:24Z
---

Slack file ingestion (src/slack-files.ts) currently accepts only PNG, JPEG, GIF, WebP, text/*, and PDFs. iPhone uploads frequently arrive as image/heic or image/heif, architecture diagrams as image/svg+xml, and team documents as .docx, .xlsx, or .pptx.

Recommended design:

1. Extended image formats (src/slack-files.ts, src/image-signature.ts):
    - Rasterize image/svg+xml to PNG using the already-installed @resvg/resvg-js with strict input size, output dimension, and timeout caps, disabling external resource/font/image fetches so untrusted SVGs cannot trigger SSRF or local file reads.
    - Decode image/heic and image/heif (validating ISO BMFF ftyp brand magic bytes) into PNG/JPEG before passing through fitDurableInput / createFitImagesExtension.

2. Bounded Office document text extraction (src/slack-files.ts, new src/office-files.ts):
    - Accept OOXML MIME types (.docx, .xlsx, .pptx) under strict compressed download and decompressed-entry byte caps (zip-bomb protection, rejecting symlinks/path traversal/excessive entry counts).
    - Extract bounded, untrusted-framed text/tables/slide text with clear character/sheet/slide caps and actionable warnings for encrypted, macro-corrupt, or empty documents.

Affected files: src/slack-files.ts, src/image-signature.ts, src/office-files.ts, package.json, README.md, test/slack-files.test.ts.

## Acceptance criteria

- [ ] src/slack-files.ts safely rasterizes image/svg+xml via @resvg/resvg-js with external resource loading disabled and dimension/byte caps, and converts image/heic and image/heif into model-supported raster images.
- [ ] OOXML uploads (.docx, .xlsx, .pptx) are validated against ZIP magic bytes and decompression-ratio/entry-count limits (zip-bomb protection) and extracted as bounded untrusted text.
- [ ] Encrypted, malformed, oversized, or zip-bomb files fail cleanly with actionable warnings without crashing or leaking host files.
- [ ] Unit tests cover SVG sanitization/rasterization, HEIC/HEIF conversion, OOXML extraction, and zip-bomb/malformed failure modes, and task ci passes.
