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
| `legacy-upload` | Repeated filename replacement, replay and row recovery after an interrupted upload, legacy raw JSON playback, uploads, deletions and stream removals that wait for a check rewriting the same recording, and upload cleanup that removes stale plain `.json` files without touching neighboring recording directories |
| `route-access` | Prefixed viewer access to stored JSON and v2-generated downloads, protected admin mutations, producer credential rejection, and the recording list's paging headers exposed to other origins |
| `steam-boundary` | Fake OpenID verifier and loopback profile API, denied allowlist access and provider errors |
| `stream-recovery` | Loopback reconnect, repeated starts, partial replacement, durable end, repeated discard, and fake-clock tests for reservation timeouts and a failed keepalive write |
| `conversion-recovery` | Temporary conversion artifacts, status failures, admin retry, player index jobs that finish after their recording was deleted or replaced, a deletion that removes a recording with its index or not at all, conversion and interrupted-cleanup refusing to touch a neighboring recording's regular `.json` file while listing a readable upload as a completed JSON recording the list launches, player backfill falling back from a broken `.json.gz` to an intact plain `.json` for Steam UIDs, and first backfill retrying a sparse native chunk until it matches the manifest digest |
| `playback-delivery` | Synthetic artifact serving and decoding, v2 to v1 export, lazy sidecar replay and Gear exports, event-time factions, bounded chunk traversal, converted chat, and #login passwords masked in stored files, their sidecars and uploads before any is served, with a large recording checked in bounded memory, each format checked and served on its own and a held-back protobuf played from its `.json.gz` or plain `.json`, an upload with a broken gzip ending or data after the recording refused, and no staged upload, orphaned sidecar, leftover temporary copy, other name of a file or file stored under another spelling served, nor a manifest sidecar that does not decode to its manifest |
| `map-boundary` | Synthetic ZIP and job lifecycle, authenticated SSE, stubbed CDN fallback |
| `startup` | Fake dependencies for startup, failure and shutdown wiring |

Selectors and the fixture version are in [cases.go](../internal/testkit/cases.go). The runner executes every selected step and returns nonzero for failures. A missing or skipped named Go test fails the case. Logs and `report.json` are written to a new ignored directory under `testkit/runs/`. The report records HEAD, whether the checkout is dirty, testkit source hashes, toolchain, fixture version, commands and outcomes.

## Changing cases

Use the production entry point with synthetic inputs and assert the downstream effect. Preserve exact selectors, keep the fixture version current, and avoid capturing deployment data. Run the green case, then make the smallest change that violates the same contract in a disposable clone and verify the expected failing assertion. The filename migration regression is recorded in [workflow evidence](context-evidence.md#verification). See [operational verification](operational-verification.md) for acceptance in a real environment.
