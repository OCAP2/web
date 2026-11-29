# OCAP2 Web agent guide

Start with [Contributing](CONTRIBUTING.md). Use [Maintainer context](docs/maintainer-context.md) to trace a contract, failure path, or guard and [Comment hygiene](docs/comment-hygiene.md) for comment changes.

- Read the nearest instructions before editing [Go internals](internal/AGENTS.md), [HTTP routes](internal/server/AGENTS.md), [map processing](internal/maptool/AGENTS.md), [protobuf schemas](pkg/schemas/AGENTS.md), or the [SolidJS UI](ui/AGENTS.md). `cmd/ocap-webserver` owns startup and CLI wiring. [Deployment verification](docs/operational-verification.md) covers startup, images, and platform checks.
- Inspect the working tree before editing. Preserve existing local changes and use synthetic recordings, paths, identities, secrets, and provider responses for local checks. The [testkit](testkit/README.md) is available without an application startup.
- Match [CI](.github/workflows) for Go tests and UI typecheck, lint, tests, and build when those surfaces change. Build the SPA before packaging the embedded binary. Keep tests close to the code they exercise.
- Always aim for 100% coverage in every test suite. Preserve existing coverage, test normal and failure paths deterministically, and check the coverage report for affected code. [Coverage commands](CONTRIBUTING.md#running-tests)

## Agent workflows

Use [roles and handoffs](docs/agent-workflows.md) for independent exploration, a disjoint implementation assignment, or a fresh review of a consequential change. The coordinator owns integration and final verification.

| Skill | Use when |
| --- | --- |
| [ocap-context-recovery](.agents/skills/ocap-context-recovery/SKILL.md) | Recover why a constraint exists and how to verify it |
| [ocap-contract-review](.agents/skills/ocap-contract-review/SKILL.md) | Review a producer, consumer, or recovery boundary |
| [ocap-local-verification](.agents/skills/ocap-local-verification/SKILL.md) | Select and run checks for a change |
| [ocap-testkit](.agents/skills/ocap-testkit/SKILL.md) | Run or maintain the named local cases |
