---
id: SDB-96
title: Support PDFs, broader text/code Slack attachments, and forwarded Slack messages
status: in-progress
priority: medium
labels: [multimedia, slack, web]
blocked_by: [SDB-94]
created: 2026-12-16T17:47:07Z
updated: 2026-12-16T18:08:26Z
---

Slack file ingestion (src/slack-files.ts) currently accepts only text/plain, text/markdown, application/json, application/xml, and four raster image types; PDFs, CSVs, YAML, and source/log files are rejected with warnings. Likewise, src/web-fetch.ts rejects application/pdf URLs, and src/slack.ts ignores forwarded Slack messages and link unfurl previews in event.attachments.

Recommended design:

1. Broader text/code Slack attachments (src/slack-files.ts):
    - Expand accepted text MIME types to include text/csv, text/yaml, application/x-yaml, and safe text/* subtypes (still enforcing the 1 MiB text limit, fatal UTF-8 decoding, NUL-byte rejection, and filename sanitization).

2. Bounded PDF text extraction (src/slack-files.ts, src/web-fetch.ts):
    - Add a lightweight PDF text extractor with strict caps (download size cap, page limit, extracted character cap, and execution timeout) shared by Slack PDF attachments and web_fetch PDF URLs.
    - Frame extracted PDF text as untrusted data (untrusted_web_content for web_fetch, untrusted Slack attachment block for Slack uploads).
    - Degrade cleanly with an actionable warning on encrypted, corrupt, or scanned/image-only PDFs with no extractable text.

3. Forwarded Slack messages and link unfurl previews (src/slack.ts, src/slack-transport.ts, src/slack-request.ts):
    - Inspect event.attachments on inbound app_mention and message events for forwarded/shared messages (is_msg_unfurl / is_share) and link unfurl metadata (title, title_link, text, fallback, author_name).
    - Include bounded, clearly delimited untrusted preview text in the inbound prompt context, and merge any files attached to a forwarded message into the existing file-ingestion pipeline (subject to SLACK_FILE_LIMITS.maxFiles).
    - Keep AgentBackend decoupled from Slack attachment payloads.

Affected files: src/slack-files.ts, src/web-fetch.ts, src/slack.ts, src/slack-transport.ts, src/slack-request.ts, package.json, README.md, test/slack-files.test.ts, test/web-fetch.test.ts, test/slack.test.ts.

## Acceptance criteria

- [x] src/slack-files.ts accepts text/csv, text/yaml, application/x-yaml, and safe text/* MIME types under the existing 1 MiB cap, fatal UTF-8 validation, and NUL-byte rejection.
      Evidence: src/slack-files.ts expands accepted text types via isTextMediaType (safe text/*, text/csv, text/yaml, application/x-yaml, and structured +json/+xml/code types) under 1 MiB cap, fatal UTF-8 validation, and NUL-byte rejection; verified by test/slack-files.test.ts (commit aa0d04a).
- [x] Both src/slack-files.ts and src/web-fetch.ts support bounded application/pdf text extraction with byte, page, and character caps, untrusted-content framing, and clear warnings for encrypted, corrupt, or image-only PDFs.
      Evidence: Added shared bounded PDF extractor in src/pdf.ts (unpdf, 5 MiB / 50 pages / 32k chars / 15s timeout) wired into src/slack-files.ts (<slack-file untrusted="true"> with tag neutralization) and src/web-fetch.ts (<untrusted_web_content>) with clear errors/warnings for oversized, encrypted, corrupt, and image-only PDFs; verified by test/slack-files.test.ts and test/web-fetch.test.ts (commit aa0d04a).
- [x] src/slack.ts and src/slack-transport.ts extract forwarded Slack messages and link unfurl previews from event.attachments (including shared message files where present) as bounded untrusted context on inbound messages.
      Evidence: src/slack-transport.ts extracts forwarded/shared messages (is_share/is_msg_unfurl), link unfurl previews, and deduplicated shared message files into bounded <untrusted_slack_attachment> context; wired in src/slack.ts, src/slack-request.ts, and src/slack-catch-up.ts while keeping AgentBackend decoupled; verified by test/slack.test.ts (commit aa0d04a).
- [x] Unit and integration tests cover broader text MIME types, PDF extraction and failure modes (oversized, corrupt, empty/scanned), and forwarded Slack message/unfurl extraction, and task ci passes.
      Evidence: Unit and integration tests added in test/slack-files.test.ts, test/web-fetch.test.ts, test/slack.test.ts, and test/pdf-fixtures.ts; task check:staged and task ci passed (568 pass, 0 fail across 42 files) on commit aa0d04a.
