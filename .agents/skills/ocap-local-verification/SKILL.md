---
name: ocap-local-verification
description: "Select and run OCAP2 Web Go, SolidJS, schema, and agent-workflow checks for a local change, with CI and platform coverage in view."
---

# ocap-local-verification

Start with the [contributor setup](../../../CONTRIBUTING.md), [CI workflows](../../../.github/workflows), and the [testkit cases](../../../docs/testkit.md#cases).

- Test the affected Go package with a named case or `go test ./internal/<package> -run '^TestName$' -count=1`. For shared changes, run `go test ./...` and verify 100% cross-package statement coverage with `-coverpkg=./cmd/...,./internal/...`. SQLite needs CGO and a working C compiler. Real map tool integration requires its native tools.
- For changes to stream ownership, publication/rollback locks, retry handlers, timers, or goroutines, use the [stream race check](../../../docs/testkit.md#race-detector) plus `legacy-upload` and `conversion-recovery`. Exercise end-to-end mutations through the registered prefixed mux and real SQLite, and assert both surviving database IDs and downloaded replay bytes. Use the [Go concurrency testing guidance](../../../CONTRIBUTING.md#running-tests) to choose a fake clock or an integration harness.
- For backfill or artifact-recovery changes, test across a real SQLite reopen with distinct fallback vs preferred metadata (for example different durations, authors, and UIDs), same-size compressed artifact restorations, and producer-supplied values that must not be overwritten.
- For format, decoder, or replay-analysis changes, run the same synthetic fixture through JSON, converted v1 protobuf, and native v2 protobuf paths (including missing coordinates vs `[0, 0]`, historical reconnects, and cross-group respawns with abandoned AI bodies).
- For UI changes, run `npm --prefix ui test` or pass selected files after `--`, including `RecordingSelector.test.tsx` when shared `DashboardLayout` signals change. From `ui/`, run `npx tsc --noEmit`, `npx eslint src/`, `npm run test:coverage`, and `npm run build` as applicable. Build before checking the embedded SPA.
- For schema edits, regenerate bindings using the [contributor guide](../../../CONTRIBUTING.md#protobuf-schema-changes), confirm zero unintended drift in untouched generated files, and run `playback-delivery`. For agent guidance, run `go test ./internal/agentdocs` and `git diff --check`.

Record exact commands, results, and skips. Use the [runbook](../../../docs/operational-verification.md) for checks that need a real browser, native tools, or deployed provider.
