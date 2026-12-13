---
name: ocap-contract-review
description: "Review OCAP2 Web HTTP authorization, WebSocket ingestion, recording schemas, and playback or map consumers when a contract or failure path changes."
---

# ocap-contract-review

Read the [review questions](../../../docs/maintainer-context.md#before-editing), the [recording recovery regressions](../../../docs/recording-recovery.md), and the affected [workflow evidence](../../../docs/context-evidence.md). Inspect the actual route or producer and every consuming UI, extension, or operator path.

- For credentials, check the registered route, mode, prefix, role, and unauthorized result. Producer credentials, viewer JWTs, admin JWTs, and map event tokens have different entry points.
- For recordings and formats, audit the full Producer x Format x Consumer matrix: raw/gzip JSON, legacy and new converted v1 protobuf, and legacy and new native v2 protobuf across storage readers, v1 export, Statistics/SQLite indexing, UI decoders, Units profile resolution, ORBAT, FPS diagnostics, and replay movement. Check field presence, missing coordinates vs literal origin, historical frame bounds (`startFrame > endFrame`), and explicit AI vs unknown control flags.
- For mutations and ownership, enumerate every mutator touching the same recording path or row (upload, rollback, stream finalization, stream discard/cleanup, DELETE, conversion retry, chat redaction, conversion, backfill, and startup recovery). Verify path reservations, upload-journal checks, and row-ownership checks happen before any file write or removal, and check that restart sweeps detect same-size compressed artifact restorations and correct inferred metadata when a preferred source returns.
- For shared dashboard UI state (upload revision, auth changes, privacy settings), check every mounted sibling page (`Missions`, `Players` profile and leaderboard, `Statistics` archive and mission report) through `DashboardLayout`.
- For maps, check job state and the tile/style paths against their consumers. If one operation succeeds and another fails, follow both projections into the UI and persisted state.

Report concrete findings with the input, writer and reader locations, outcome, and the test that does or should exercise it. Mark actual provider or deployment verification separately. Use the [testkit](../../../docs/testkit.md) for applicable local cases.
