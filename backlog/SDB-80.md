---
id: SDB-80
title: Migrate remaining flat-file runtime stores to app.sqlite
status: in-progress
priority: high
labels: [storage, reliability]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T19:19:29Z
---

After SDB-88 introduces owner.sqlite, session.sqlite (pi-durable conversations), and the shared app.sqlite database, remaining operational state still lives across separate JSON flat files (schedules, automations, event-deduplicator, thread-replies, slack-catch-up, abuse-gate) managed by src/json-file.ts.

Recommended design:

- Add schema migrations and typed SQLite tables in app.sqlite for ScheduleStore, AutomationStore, EventDeduplicator, ThreadReplyStore, SlackCatchUpStore, and AbuseGate behind their existing public interfaces.
- Run a one-time automatic startup migration importing any existing JSON state files transactionally into app.sqlite and renaming originals to .migrated backups (never deleting user data).
- Retire src/json-file.ts once no flat-file stores remain, and evaluate whether ScheduleStore can optionally leverage pi-durable defineTask + runtime.sleep (matching ../agent/src/schedules/schedules.ts) or stay cleanly table-driven in app.sqlite.

Affected files: src/storage/store.ts, src/schedules.ts, src/automations.ts, src/event-deduplicator.ts, src/thread-reply-store.ts, src/slack-catch-up-store.ts, src/abuse-gate.ts, src/application.ts, test/.

## Acceptance criteria

- [ ] Schedule, automation, event-deduplicator, thread-reply, slack-catch-up, and abuse-gate stores persist transactionally in app.sqlite with versioned schema migrations.
- [ ] Existing JSON state files migrate automatically on first boot without data loss and retain .migrated backups.
- [ ] Obsolete JSON flat-file store scaffolding (src/json-file.ts) is removed when unused and doctor validates app.sqlite health.
- [ ] Migration, crash-atomicity, and all existing store/application tests pass under task ci.
