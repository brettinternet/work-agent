---
id: SDB-80
title: Migrate flat-file runtime state to SQLite with exclusive process-ownership locking
status: todo
priority: high
labels: [storage, reliability]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T17:36:25Z
---

Runtime state is currently spread across multiple JSON flat files (conversations.json, schedules.json, automations.json, event-deduplicator, thread-replies, abuse-gate) managed by src/json-file.ts, and single-instance ownership relies on Unix socket/file checks that can race or leave stale state after SIGKILL.

Adapt the SQLite storage and exclusive-lock pattern from ../agent (src/storage/bun-sqlite.ts and .state/owner.sqlite) while keeping work-agent's pluggable AgentBackend abstraction (pi, claude, codex) intact:

Recommended design:

- Introduce a lightweight bun:sqlite state store (state.sqlite) under the state directory with WAL mode, busy_timeout, schema migrations table, and strict 0700 directory / 0600 file permissions (rejecting symlinks and world/group-readable files).
- Hold a dedicated owner.sqlite connection in an active BEGIN EXCLUSIVE transaction for the lifetime of the service process; competing instances fail immediately and SIGKILL releases the OS lock cleanly without stale-PID lock stealing.
- Migrate existing stores (ConversationStore, ScheduleStore, AutomationStore, EventDeduplicator, ThreadReplyStore, AbuseGate) behind the same public interfaces onto typed SQLite tables with transactional writes.
- Auto-migrate existing JSON state files once on startup (renaming originals to .migrated backups rather than deleting) so upgrades from current deployments are seamless and lossless.
- Do NOT switch backends to @earendil-works/pi-durable unless Claude and Codex CLI backend parity is intentionally dropped; keep Pi/Claude/Codex conversation execution decoupled from host state storage.

Affected files: src/state-db.ts, src/process-lock.ts, src/application.ts, src/conversation-store.ts, src/schedules.ts, src/automations.ts, src/event-deduplicator.ts, src/thread-reply-store.ts, src/abuse-gate.ts, src/doctor.ts, test/.

## Acceptance criteria

- [ ] owner.sqlite acquires an OS-backed exclusive lock at startup, rejects a second concurrent work-agent instance cleanly, and recovers immediately after SIGKILL without manual lock cleanup.
- [ ] Conversation, schedule, automation, deduplication, thread-reply, and abuse-gate stores persist transactionally in SQLite with WAL mode and 0700/0600 permissions.
- [ ] Existing JSON state files migrate automatically on first boot without data loss and retain .migrated backups.
- [ ] Subprocess SIGKILL recovery tests and existing store/application test suites pass under task ci.
