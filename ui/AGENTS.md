# SolidJS frontend

- API shapes, prefixed URLs, credential handling, and the local/CDN map fallback live in [apiClient.ts](src/data/apiClient.ts). Trace playback data through the format-specific decoders, chunk manager, and playback engine.
- For combat summaries, full-mission analysis, player profiles, or transmission overlays, read the [playback contracts](../docs/streaming-architecture.md#playback-analysis-and-player-detail). For Gear export changes, use the [Arsenal import verification](../docs/operational-verification.md#arsenal-loadout-import).
- Keep existing component, CSS module, and i18n conventions. Use synthetic fetch responses, timers, and recording bytes in Vitest. Check the [local verification skill](../.agents/skills/ocap-local-verification/SKILL.md) for the UI equivalents of CI.
- `npm run build` writes the SPA consumed by the [Go embed](../internal/frontend/embed.go). Verify route or asset-base changes with a non-root prefix.
