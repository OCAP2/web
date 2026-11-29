# Map processing

- The web import handler owns ZIP extraction and hands an explicit cleanup directory to [JobManager](jobmanager.go). CLI inputs have a different lifetime. Preserve the world name from metadata and the output layout consumed by [the scanner](scanner.go) and the [UI](../../ui/AGENTS.md).
- When editing [styles](styles.go), preserve category paint order so arbitrary input layer order gives the same rendering. Keep the style variants and exported geometry types in sync with their producers and consumers.
- Read the [map recovery and verification runbook](../../docs/operational-verification.md#map-import-and-recovery) for job failures, cleanup, tool availability, and local checks.
