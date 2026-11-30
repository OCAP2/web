---
name: ocap-local-verification
description: "Select and run OCAP2 Web Go, SolidJS, schema, and agent-workflow checks for a local change, with CI and platform coverage in view."
---

# ocap-local-verification

Start with the [contributor setup](../../../CONTRIBUTING.md), [CI workflows](../../../.github/workflows), and the [testkit cases](../../../docs/testkit.md#cases).

- Test the affected Go package with a named case or `go test ./internal/<package> -run '^TestName$' -count=1`. For shared changes, run `go test ./...`. SQLite needs CGO and a working C compiler. Real map tool integration requires its native tools.
- For changes to stream ownership, timers, or goroutines, use the [stream race check](../../../docs/testkit.md#race-detector). Use the [Go concurrency testing guidance](../../../CONTRIBUTING.md#running-tests) to choose a fake clock or an integration harness.
- For UI changes, run `npm --prefix ui test` or pass selected files after `--`. From `ui/`, run `npx tsc --noEmit`, `npx eslint src/`, and `npm run build` as applicable. Build before checking the embedded SPA.
- For schema edits, regenerate bindings using the [contributor guide](../../../CONTRIBUTING.md#protobuf-schema-changes) and run `playback-delivery`. For agent guidance, run `go test ./internal/agentdocs` and `git diff --check`.

Record exact commands, results, and skips. Use the [runbook](../../../docs/operational-verification.md) for checks that need a real browser, native tools, or deployed provider.
