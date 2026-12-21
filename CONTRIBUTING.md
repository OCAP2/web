# Contributing

- [Maintainer context](docs/maintainer-context.md) maps contracts, failure recovery, and review evidence.
- [Comment hygiene](docs/comment-hygiene.md) covers keeping rationale and directives where maintainers need them.
- [Agent workflows](docs/agent-workflows.md) and the [local testkit](docs/testkit.md) document scoped handoffs and reproducible checks.

## Prerequisites

| Tool | Version | Notes |
|------|---------|-------|
| [Go](https://golang.org/dl/) | See [go.mod](go.mod) | Backend, with a C compiler for SQLite |
| [Node.js](https://nodejs.org/) | 24+ | Frontend build |
| [protoc](https://grpc.io/docs/protoc-installation/) | 3+ | Only if editing `.proto` files |

## Development Setup

```bash
git clone https://github.com/OCAP2/web.git
cd web

# Install frontend dependencies
npm ci --prefix ui

# Copy the example config (requires a valid secret to start the server)
cp setting.json.example setting.json
# Edit setting.json — at minimum change "secret" from "change-me"
```

### Frontend development (SolidJS/TypeScript)

Use the Vite dev server for hot module replacement. API requests are proxied to the Go server, so no frontend build is needed — Vite serves the frontend directly from source.

```bash
# Terminal 1 — start the Go server (serves only the API)
go run ./cmd/ocap-webserver

# Terminal 2 — start the Vite dev server (localhost:5173)
cd ui && npm run dev
```

Edit files in `ui/` — changes appear instantly in the browser via HMR.

### Backend development (Go)

Build the frontend once, then iterate on Go code:

```bash
cd ui && npm run build && cd ..
go run ./cmd/ocap-webserver
```

The frontend is embedded into the binary via `//go:embed`, so you only need to rebuild it when frontend code changes. At runtime, setting `OCAP_STATIC` to a directory path overrides the embedded files.

## Project Structure

```
cmd/
  ocap-webserver/       # Server entry point and CLI commands
  ocap-testkit/         # Local testkit entry point
internal/
  server/               # HTTP handlers, repositories, configuration
  frontend/             # Embedded SPA (go:embed)
  conversion/           # Background format conversion worker
  storage/              # Storage engines (JSON, Protobuf)
  maptool/              # Map tile pipeline
  testkit/              # Local testkit runner and case catalog
pkg/schemas/
  protobuf/             # Protobuf schema and generated code
ui/            # SolidJS + Vite + TypeScript frontend source
assets/                 # Marker SVGs, ammo icons, fonts
```

## Running Tests

```bash
# Go tests
go test ./...

# Frontend tests
cd ui
npm test
```

Aim for 100% coverage in every test suite. Check the coverage report for the affected code and add deterministic tests for missing behavior, including errors. Report any remaining gaps when submitting the change.

```bash
# From the repository root
go test -coverprofile=cover.out -coverpkg=./cmd/...,./internal/... ./...
go tool cover -func=cover.out
npm --prefix ui run test:coverage
```

The unit tests run without a layout engine. To check that the admin page scrolls and pages with the mouse, run the built UI in an installed Chrome, Chromium or Edge. `CHROME_PATH` selects another browser.

```bash
npm --prefix ui run build
npm --prefix ui run test:browser
```

Use [Go's `testing/synctest`](https://pkg.go.dev/testing/synctest) for timer and goroutine tests that stay in process. Wait for a competing goroutine to block with `synctest.Wait()` before checking an intermediate state. Keep real WebSocket and SQLite integration checks on the existing harnesses. Use the [testkit race option](docs/testkit.md#race-detector) when reviewing streaming or other concurrent Go changes.

## Making Changes

1. Create a branch from `main`
2. Make your changes
3. Run `go test ./...` and `cd ui && npm test` to verify
4. Commit using [conventional commit](https://www.conventionalcommits.org/) messages:
   - `feat:` new functionality
   - `fix:` bug fixes
   - `refactor:` code restructuring without behavior change
   - `docs:` documentation only
   - `test:` adding or updating tests
5. Open a pull request against `main`

## Protobuf Schema Changes

The schemas in [pkg/schemas](pkg/schemas) are the source. Regenerate Go with `protoc` and `protoc-gen-go` on PATH:

```bash
go generate ./pkg/schemas/...
```

Regenerate the affected TypeScript binding with the `ts-proto` version in its header, 2.12.0, and its default options. The decoders import [v1](ui/src/data/decoders/generated/ocap.pb.ts) or [v2](ui/src/data/decoders/generated/v2/ocap_v2.ts):

```bash
npm install --prefix "$TMPDIR/ts-proto" ts-proto@2.12.0
plugin="$TMPDIR/ts-proto/node_modules/.bin/protoc-gen-ts_proto"  # protoc-gen-ts_proto.cmd on Windows
mkdir -p "$TMPDIR/ts-out"
protoc --plugin=protoc-gen-ts_proto="$plugin" --ts_proto_out="$TMPDIR/ts-out" -I pkg/schemas/protobuf/v1 ocap.proto
cp "$TMPDIR/ts-out/ocap.ts" ui/src/data/decoders/generated/ocap.pb.ts
protoc --plugin=protoc-gen-ts_proto="$plugin" --ts_proto_out="$TMPDIR/ts-out" -I pkg/schemas/protobuf/v2 ocap_v2.proto
cp "$TMPDIR/ts-out/ocap_v2.ts" ui/src/data/decoders/generated/v2/ocap_v2.ts
```

With protoc 25.1 and protoc-gen-go 1.36.11, both schemas regenerate byte for byte, except the protoc version that the v2 TypeScript header records (3.19.1). Keep the header of a binding you did not change. Preserve the decoder-facing shapes and verify the generated diff and `playback-delivery` case.

Preserve field numbers, wire types, defaults, and field presence for stored recordings. Check the affected recording versions and every writer and decoder using the changed field.

## Docker Build

The Dockerfile handles both the frontend and backend build:

```bash
docker build -t ocap-webserver .
```

This runs a multi-stage build: Node builds the frontend, then Go compiles the binary with the frontend embedded.
