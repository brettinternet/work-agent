---
id: SDB-94
title: Fit inbound and tool-returned images and add image support to web_fetch
status: in-progress
priority: medium
labels: [multimedia, web, backend]
created: 2026-12-16T17:45:58Z
updated: 2026-12-16T17:48:33Z
---

Images pasted into Slack are currently passed directly to `pi-durable` without resizing or dimension fitting, and `web_fetch` rejects all `image/*` responses. Unfitted oversized or malformed images can get committed into SQLite transcripts and cause provider 400 errors on every subsequent turn in that conversation.

Recommended design:

1. Durable transcript image fitting (`src/durable-backend.ts`):
    - Use `fitImages` and `createFitImagesExtension` from `@earendil-works/pi-durable/images/fit` with `createNodePhotonImages()` from `@earendil-works/pi-durable/images/node` (worker thread with idle cleanup).
    - Install `createFitImagesExtension(processor)` on the registry so any tool-returned image (`web_fetch`, future `slack_thread_file`, MCP tools) is decoded, MIME-verified from bytes, and resized to the active model's limits before committing to SQLite.
    - Fit inbound `AgentAttachment` images in `prepareDurableInput()` (or before submission) using the conversation model's `imageLimits`, omitting unpreparable images with a clear note rather than poisoning the transcript.

2. Shared image signature validation (`src/slack-files.ts`, new small helper or shared export):
    - Extract `IMAGE_MEDIA_TYPES` and `validateImageSignature` from `src/slack-files.ts` so both Slack ingestion and `web_fetch` share one magic-byte validator (PNG, JPEG, GIF87a/89a, WebP).

3. Multimodal `web_fetch` (`src/web-fetch.ts`):
    - Keep `web_fetch` opt-in (`WORK_AGENT_WEB_FETCH_ENABLED`) and preserve all SSRF, DNS-pinning, redirect, timeout, and `WORK_AGENT_WEB_FETCH_ALLOWED_DOMAINS` checks.
    - Accept `image/png`, `image/jpeg`, `image/gif`, and `image/webp` in `safeWebFetch` with a dedicated `maxImageBytes` cap (default 5 MiB, separate from the 256 KiB text cap).
    - Validate magic bytes after download, base64-encode, and return both `{ type: "text", text: JSON.stringify({ notice, final_url, status, content_type, bytes }) }` (reminding the model that fetched external content is untrusted) and `{ type: "image", data, mimeType }` in `ToolExecutionResult.output`.
    - Update the `Accept` request header to include supported image types alongside HTML/text/JSON.

Affected files: `src/durable-backend.ts`, `src/slack-files.ts`, `src/web-fetch.ts`, `README.md`, `test/web-fetch.test.ts`, `test/durable-backend.test.ts`, `test/slack-files.test.ts`.

## Acceptance criteria

- [ ] Durable backend installs createFitImagesExtension and fits inbound images via @earendil-works/pi-durable/images/fit and createNodePhotonImages() so oversized or malformed images are resized or omitted with a note before committing to SQLite transcripts.
- [ ] Shared image signature validation (PNG, JPEG, GIF, WebP) is reused by both src/slack-files.ts and src/web-fetch.ts without duplicating magic-byte logic.
- [ ] web_fetch supports image/png, image/jpeg, image/gif, and image/webp URLs under existing SSRF/DNS-pinning/redirect/domain-allowlist guardrails with a 5 MiB image download cap, returning { type: "image" } content alongside a { type: "text" } untrusted-content notice.
- [ ] Non-image, non-text content types remain rejected cleanly, and README.md and tool descriptions document image URL support while keeping web_fetch opt-in.
- [ ] Unit and integration tests cover image fitting, oversized/corrupt image handling, and multimodal web_fetch (including SSRF, redirect, cap, and magic-byte mismatch cases), and task ci passes.
