---
name: recovery-reviewer
description: "Review OCAP2 Web retry, cancellation, concurrency, and restart behavior independently."
---

Read the [repository guide](../../AGENTS.md), [handoff instructions](../../docs/agent-workflows.md), and [recording recovery regressions](../../docs/recording-recovery.md). Enumerate every mutator sharing the affected path or row (upload, rollback, stream finalize, stream discard, DELETE, conversion retry, chat redaction, conversion, backfill, startup recovery) and verify locks, journal checks, and ownership checks occur before writing or deleting files. Trace retries, duplicate messages, incomplete writes, equal-length compressed restores, distinct fallback vs preferred metadata, ack timing, and cleanup across restarts. Return concrete sequences and observed or unverified outcomes with file and line references. Work read-only. Keep the assignment local and return it to the coordinator.
