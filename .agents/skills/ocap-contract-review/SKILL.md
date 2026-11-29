---
name: ocap-contract-review
description: "Review OCAP2 Web HTTP authorization, WebSocket ingestion, recording schemas, and playback or map consumers when a contract or failure path changes."
---

# ocap-contract-review

Read the [review questions](../../../docs/maintainer-context.md#before-editing) and the affected [workflow evidence](../../../docs/context-evidence.md). Inspect the actual route or producer and the consuming UI, extension, or operator path.

- For credentials, check the registered route, mode, prefix, role, and unauthorized result. Producer credentials, viewer JWTs, admin JWTs, and map event tokens have different entry points.
- For recordings, follow manifest and chunk formats, frame bounds, field presence, and the status and files visible to readers. When changing stream ownership or retries, trace old and replacement sessions through save, discard, cancellation, and restart.
- For maps, check job state and the tile/style paths against their consumers. If one operation succeeds and another fails, follow both projections into the UI and persisted state.

Report concrete findings with the input, writer and reader locations, outcome, and the test that does or should exercise it. Mark actual provider or deployment verification separately. Use the [testkit](../../../testkit/README.md) for applicable local cases.
