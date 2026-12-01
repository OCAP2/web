# OCAP2 Web agent guide

Start with [Contributing](CONTRIBUTING.md). Use [Maintainer context](docs/maintainer-context.md) to trace a contract, failure path, or guard and [Comment hygiene](docs/comment-hygiene.md) for comment changes.

- Verify [HTTP authorization](internal/server/handler.go) through the registered mux under a non-root prefix. Viewer, admin, and producer routes use different credentials. Use the [streaming contract](docs/streaming-architecture.md) for ingestion, recording formats, and playback. Follow the [schema generation instructions](CONTRIBUTING.md#protobuf-schema-changes) for protobuf changes.
- Native v2 recordings get a v1 JSON copy and fall back to it when v2 writing fails; `streaming.protobufOnly` and `streaming.disableV1Fallback` opt out. A download of a v2 recording without the copy converts it on demand. Keep existing v1 JSON and schema-v1 protobuf recordings readable.
- Keep the UI's SolidJS, CSS module, and i18n conventions. Use the [operational runbook](docs/operational-verification.md) for startup, native map tooling, and Arsenal imports.
- Inspect the working tree before editing. Preserve local changes and use synthetic recordings, paths, identities, secrets, and provider responses for local checks. The [testkit](docs/testkit.md) is available without an application startup.
- Match [CI](.github/workflows) for Go tests and UI typecheck, lint, tests, and build when those surfaces change. Build the SPA before packaging the embedded binary. Keep tests close to the code they exercise.
- Always aim for 100% coverage in every test suite. Preserve existing coverage, test normal and failure paths deterministically, and check the coverage report for affected code. [Coverage commands](CONTRIBUTING.md#running-tests)

## Agent workflows

Use [roles and handoffs](docs/agent-workflows.md) for independent exploration, a disjoint implementation assignment, or a fresh review of a consequential change. The coordinator owns integration and final verification.

Use [Go source navigation](docs/agent-workflows.md#go-source-navigation) for symbol-level caller evidence.

| Skill | Use when |
| --- | --- |
| [ocap-context-recovery](.agents/skills/ocap-context-recovery/SKILL.md) | Recover why a constraint exists and how to verify it |
| [ocap-contract-review](.agents/skills/ocap-contract-review/SKILL.md) | Review a producer, consumer, or recovery boundary |
| [ocap-local-verification](.agents/skills/ocap-local-verification/SKILL.md) | Select and run checks for a change |
| [ocap-testkit](.agents/skills/ocap-testkit/SKILL.md) | Run or maintain the named local cases |
