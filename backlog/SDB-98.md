---
id: SDB-98
title: Support HEIC/SVG images and Office documents (.docx, .xlsx, .pptx) in Slack file ingestion
status: in-progress
priority: medium
labels: [multimedia, slack]
created: 2026-12-16T18:27:29Z
updated: 2026-12-16T18:48:35Z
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

- [x] src/slack-files.ts safely rasterizes image/svg+xml via @resvg/resvg-js with external resource loading disabled and dimension/byte caps, and converts image/heic and image/heif into model-supported raster images.
      Evidence: src/slack-files.ts sanitizes and rasterizes image/svg+xml via @resvg/resvg-js (loadSystemFonts:false, no fontDirs/fontFiles, external image/script/foreignObject/@import/url/href stripped, 1 MiB / 2048px / 10s caps) and decodes image/heic and image/heif (ISO BMFF ftyp brand check in src/image-signature.ts + libheif-js/wasm-bundle -> PNG) into model-supported image/png attachments (commit 4c4f9c3).
- [x] OOXML uploads (.docx, .xlsx, .pptx) are validated against ZIP magic bytes and decompression-ratio/entry-count limits (zip-bomb protection) and extracted as bounded untrusted text.
      Evidence: src/office-files.ts validates OOXML (.docx, .xlsx, .pptx) against ZIP magic bytes, central-directory entry count (500), per-entry/total decompressed byte caps (4 MiB / 16 MiB), and 100:1 decompression-ratio limits with bounded inflateRawSync maxOutputLength, returning bounded text framed as untrusted via prepareTextPrompt (commit 4c4f9c3).
- [x] Encrypted, malformed, oversized, or zip-bomb files fail cleanly with actionable warnings without crashing or leaking host files.
      Evidence: Encrypted (OLE2/CFB and ZIP flag 0x01), malformed, oversized, XXE/DOCTYPE, symlink, path-traversal, zip-bomb, and empty files fail cleanly with actionable warnings in ingestSlackFiles without crashing or reading host files (commit 4c4f9c3).
- [x] Unit tests cover SVG sanitization/rasterization, HEIC/HEIF conversion, OOXML extraction, and zip-bomb/malformed failure modes, and task ci passes.
      Evidence: test/slack-files.test.ts covers SVG sanitization/rasterization, HEIC/HEIF conversion, OOXML .docx/.xlsx/.pptx extraction, and zip-bomb/forged-header/symlink/path-traversal/XXE/encrypted/malformed failure modes; task ci passed (578 pass, 0 fail across 42 files).
