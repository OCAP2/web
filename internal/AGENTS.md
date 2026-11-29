# Go internals

- [Ingestion](ingestion) and [server](server/AGENTS.md) share the extension wire protocol and stream ownership. Read the [streaming contract](../docs/streaming-architecture.md) before changing ACKs, resumable state, discard, or finalization.
- [Storage](storage), the background [conversion worker](conversion), and [convert CLI](convertcli) share the recording format. Trace status and on-disk output into the UI consumer before changing which files a retry or recovery step removes. Use the format and delivery checks in [Maintainer context](../docs/maintainer-context.md).
- [Map processing](maptool/AGENTS.md) has external tool and output layout constraints. [Frontend embed](frontend/embed.go) consumes the Vite build and supports API-only development through the empty embed.
