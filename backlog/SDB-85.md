---
id: SDB-85
title: Add idle-gap local-time context headers and SVG-to-PNG chart visuals for Slack threads
status: done
priority: medium
labels: [product, ux]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T19:33:51Z
---

Two lightweight UX improvements from ../agent translate cleanly to Slack work threads on pi-durable (SDB-88):

1. Idle-gap local-time headers (ported from ../agent/src/context.ts formatTimeHeader):

- Prepend a compact local-time header (e.g. [Mon Dec 14, 09:15 MST — 3h since last message]) to a Slack turn using pi-durable ContextView timestamps only when the conversation is fresh, the local calendar day rolled over, or >= 15 minutes elapsed since the previous user turn.
- Omit the header on rapid back-and-forth turns to avoid token noise, giving the model accurate temporal awareness ("yesterday", "this morning", "two hours ago") without extra tool calls.

2. Typed SVG-to-PNG thread visuals (ported from ../agent/src/channels/visuals.ts using @resvg/resvg-js):

- Register a narrow slack_send_visual defineTool accepting strictly validated structured chart specs (bar, line, timeline, stats — never raw SVG/HTML from untrusted text) with XML escaping and bounded item/dimension caps.
- Render clean high-DPI PNGs in-process with @resvg/resvg-js and upload directly to the active Slack thread via files.uploadV2 (reusing existing Slack delivery and per-turn budget controls).
- Pairs naturally with brokered-git-insights (commit velocity, top contributors, churn) and GitHub/Linear summaries.

Affected files: src/context-time.ts, src/visuals.ts, src/durable-backend.ts, src/slack-delivery.ts, package.json, test/context-time.test.ts, test/visuals.test.ts, README.md.

## Acceptance criteria

- [x] formatTimeHeader emits a compact local-time header on first turn, local date rollover, and idle gaps >= 15m, and returns null during active back-and-forth exchanges.
      Evidence: Implemented formatTimeHeader, lastUserTimestamp, and prependTimeHeader in src/context-time.ts and wired into DurableAgentBackend.run() via pi-durable ContextView; verified first turn, local date rollover (UTC + America/Denver), >= 15m idle gaps, and null on rapid exchanges in test/context-time.test.ts.
- [x] Visual renderer accepts only typed chart specs (bar, line, timeline, stats), escapes all text safely, enforces item/dimension limits, and produces valid PNG buffers via @resvg/resvg-js.
      Evidence: Implemented typed bar, line, timeline, and stats SVG-to-PNG renderer in src/visuals.ts using @resvg/resvg-js with XML/control-char escaping, strict item caps (14/32/16/8), bounded dimensions (900x1600 SVG, 1800px max PNG width), and rejection of raw SVG/untyped specs; verified in test/visuals.test.ts.
- [x] Uploaded Slack thread visuals respect conversation routing, turn budgets, and failure fallback without breaking text replies.
      Evidence: Wired slack_send_visual through DurableAgentBackend, buildSlackRequestContext (MAX_VISUALS_PER_REQUEST=3, locked active channel/thread routing), and uploadSlackVisual (files.uploadV2 with sanitized captions and non-throwing fallback receipt + operator_error log); verified routing, turn tool budget enforcement, and fallback text reply in test/visuals.test.ts.
- [x] Unit tests for time headers and SVG/PNG rendering pass under task ci.
      Evidence: task ci passed completely (betterleaks, biome, shellcheck, prettier, tsc --noEmit, config checks, and 511/511 unit and integration tests across 38 files including test/context-time.test.ts and test/visuals.test.ts).
