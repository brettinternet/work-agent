---
id: SDB-85
title: Add idle-gap local-time context headers and SVG-to-PNG chart visuals for Slack threads
status: todo
priority: medium
labels: [product, ux]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T18:41:18Z
---

Two lightweight UX improvements from ../agent translate cleanly to Slack work threads:

1. Idle-gap local-time headers (adapted from ../agent/src/context.ts formatTimeHeader):

- Prepend a compact local-time header (e.g. [Mon Dec 14, 09:15 MST — 3h since last message]) to a Slack turn only when the conversation is fresh, the local calendar day rolled over, or >= 15 minutes elapsed since the previous user turn.
- Omit the header on rapid back-and-forth turns to avoid token noise, giving the model accurate temporal awareness ("yesterday", "this morning", "two hours ago") without extra tool calls.

2. Typed SVG-to-PNG thread visuals (adapted from ../agent/src/channels/visuals.ts using @resvg/resvg-js):

- Add a narrow slack_send_visual tool accepting strictly validated structured chart specs (bar, line, timeline, stats — never raw SVG/HTML from untrusted text) with XML escaping and bounded item/dimension caps.
- Render clean high-DPI PNGs in-process with @resvg/resvg-js and upload directly to the active Slack thread via files.uploadV2 (reusing existing Slack delivery and per-turn budget controls).
- Pairs naturally with brokered-git-insights (commit velocity, top contributors, churn) and GitHub/Linear summaries.

Affected files: src/context-time.ts, src/visuals.ts, src/slack-delivery.ts, src/agent-prompt.ts, src/capability-bridge.ts, package.json, test/context-time.test.ts, test/visuals.test.ts, README.md.

## Acceptance criteria

- [ ] formatTimeHeader emits a compact local-time header on first turn, local date rollover, and idle gaps >= 15m, and returns null during active back-and-forth exchanges.
- [ ] Visual renderer accepts only typed chart specs (bar, line, timeline, stats), escapes all text safely, enforces item/dimension limits, and produces valid PNG buffers via @resvg/resvg-js.
- [ ] Uploaded Slack thread visuals respect conversation routing, turn budgets, and failure fallback without breaking text replies.
- [ ] Unit tests for time headers and SVG/PNG rendering pass under task ci.
