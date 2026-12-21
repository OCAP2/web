# Local testkit

Run these commands from the repository root with the Go version in [go.mod](../go.mod), CGO and a C compiler for SQLite. Install the Go module dependencies and run `npm ci --prefix ui` before using UI cases. Use the Node version in [UI CI](../.github/workflows/ui.yml).

```sh
go run ./cmd/ocap-testkit list
go run ./cmd/ocap-testkit run filename-migration stream-recovery
go run ./cmd/ocap-testkit run
```

The runner uses cached dependencies, disables Go module and toolchain downloads in test subprocesses, and passes through toolchain settings from a small environment allowlist. It uses temporary data from the tests, fake providers and loopback servers. Set any custom Go cache paths or compiler settings in the invoking shell. The runner uses the checked-out code and test dependencies. Its proxy settings are a fallback for standard HTTP clients. The cases must use fake or loopback providers for isolation.

On Windows, older MinGW distributions can fail to declare `GetTickCount64` when building SQLite. With TDM-GCC 9.2, the following process-local setting selects the Windows API level SQLite requires:

```powershell
$env:CGO_CFLAGS='-O2 -g -D_WIN32_WINNT=0x0600'
go run ./cmd/ocap-testkit run
```

## Race detector

Run the stream case with Go's race detector when changing ownership, retries, or background work.

```sh
go run ./cmd/ocap-testkit run -race stream-recovery
```

Put `-race` immediately after `run`. It instruments Go steps in the selected cases and records the exact command in the report. UI steps run normally. Use a [supported compiler and platform](https://go.dev/doc/articles/race_detector#Requirements). Coverage and race detection measure different things. The detector reports races on paths exercised by the selected tests. [Go race detector](https://go.dev/doc/articles/race_detector#How_To_Use)

For a diagnostic goroutine-leak profile after three synthetic reconnect-and-discard cycles, run the focused integration test with `OCAP_STREAM_LEAK_PROFILE=1 go test ./internal/server -run '^TestStreamRecoveryLeakProfile$' -count=1`. The profile is written to stderr for inspection and does not impose a process-wide leak threshold. Go's reachability-based profile may miss blockers reachable from globals or runnable goroutines.

## Cases

| Case | Evidence |
| --- | --- |
| `filename-migration` | Legacy filename repair, collisions, interrupted scans, and additive SQLite indexes |
| `legacy-upload` | Repeated filename replacement, replay and row recovery after an interrupted upload, chat masking after rollback, legacy raw JSON playback, file mutations that wait for chat checks, and pending rollbacks that block deletion and reserve the recording's paths against neighboring conversions |
| `route-access` | Prefixed viewer access to stored JSON and v2-generated downloads, protected admin mutations, producer credential rejection, the recording list's paging headers exposed to other origins, SQLite file isolation, managed key restrictions on private downloads, audit and leaderboard pages that repeat and skip nothing while the archive changes, and edits that keep the fields they do not name |
| `steam-boundary` | Fake OpenID verifier and loopback profile API, denied allowlist access and provider errors |
| `stream-recovery` | Loopback reconnect, repeated starts, partial replacement, historical reconnect across Statistics and replay, atomic final counters, repeated discard, same-name upload during stale discard or late `end_mission` save, discards that keep files another recording owns, conflicting live-session selectors that leave both producers connected, and fake-clock reservation and keepalive checks |
| `conversion-recovery` | Recovery racing a completed conversion, startup held back by an active conversion under any spelling of the database path, a storage format left alone during a conversion, staged replacement and rollback, retries with missing or truncated sources, batch limits, status failures, admin retry respecting upload rollback for native-only recordings, stale player index jobs, neighboring `.json` files, digest-checked first backfill, same-size compressed artifact restore after restart, v1 and v2 manifest repair, combined chunk and sidecar repair, stale live counts, and reindexing with inferred-duration correction after a preferred JSON source returns |
| `playback-delivery` | Agent positions that match JSON playback for vehicles and role changes, download URLs that stay with their recording, same-size and same-mtime analysis repairs, historical and truncated v1 frame reads, player timeline agreement with Statistics, and synthetic artifact serving and decoding (including missing JSON/protobuf coordinates vs origin `[0, 0]`, converted v1 `player_uid` cross-group respawn, and Units dead-life vs AI-body resolution), v2 to v1 export, lazy sidecar replay and Gear exports, event-time factions, bounded chunk traversal, converted chat, and #login passwords masked in stored files, their sidecars and uploads before any is served, with a large recording checked in bounded memory, each format checked and served on its own and a held-back protobuf played from its `.json.gz` or plain `.json`, an upload with a broken gzip ending or data after the recording refused, and no staged upload, orphaned sidecar, leftover temporary copy, other name of a file or file stored under another spelling served, nor a manifest sidecar that does not decode to its manifest |
| `map-boundary` | Synthetic ZIP and job lifecycle, agent imports confined to their directory, authenticated SSE, stubbed CDN fallback |
| `startup` | SQLite path and signing key validation, a generated signing key kept out of the database, startup from an SQLite URI, startup recovery, and graceful job shutdown with a database reopen |

Selectors and the fixture version are in [cases.go](../internal/testkit/cases.go). The runner executes every selected step and returns nonzero for failures. A missing or skipped named Go test fails the case. Logs and `report.json` are written to a new ignored directory under `testkit/runs/`. The report records HEAD, whether the checkout is dirty, testkit source hashes, toolchain, fixture version, commands and outcomes.

## Changing cases

Use the production entry point with synthetic inputs and assert the downstream effect. Preserve exact selectors, keep the fixture version current, and avoid capturing deployment data. Run the green case, then make the smallest change that violates the same contract in a disposable clone and verify the expected failing assertion. The filename migration regression is recorded in [workflow evidence](context-evidence.md#verification). See [operational verification](operational-verification.md) for acceptance in a real environment.
