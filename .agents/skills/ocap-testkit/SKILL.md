---
name: ocap-testkit
description: "Run and maintain the OCAP2 Web testkit for isolated route, migration, stream, conversion, playback, map, and startup cases."
---

# ocap-testkit

Read the [testkit runbook](../../../docs/testkit.md). List with `go run ./cmd/ocap-testkit list`. Run one or several cases with `go run ./cmd/ocap-testkit run <case> ...`, or omit the names for the full catalog. Check the report and logs emitted by the command.

For a stream concurrency change, run `go run ./cmd/ocap-testkit run -race stream-recovery` on a [supported toolchain](../../../docs/testkit.md#race-detector).

Reuse a focused Go or Vitest check before adding a fixture. Use temporary files, synthetic recording bytes, or a fake provider on loopback. Keep a case independent of deployed services, real recordings, user settings, and credentials. Pin test selectors and bump the fixture version when changing case inputs or expected behavior.

For a regression proof, make the smallest change that violates the contract in a disposable clone. Run the same case and inspect its failing assertion and downstream state. Retain the local report and record the mutation outside the tracked case catalog.
