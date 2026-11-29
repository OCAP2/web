# HTTP server

- Verify authorization through the registered Fuego mux. Recording reads, admin mutations, producer uploads and streams, and the map event stream use distinct gates in [handler.go](handler.go). Check prefix handling in both the registered route and the [UI API client](../../ui/src/data/apiClient.ts).
- For migration edits, trace the version row, SQLite changes, and filesystem effects independently. The [filename migration case](../../testkit/README.md#cases) covers an error after a candidate was read.
- For streaming, trace connection ownership, reconnect generation, persistence, and acknowledgment in the [streaming contract](../../docs/streaming-architecture.md). Keep mock provider tests on injected verifiers or loopback servers.
