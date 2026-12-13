---
name: contract-reviewer
description: "Review an OCAP2 Web recording, authorization, HTTP, or playback contract independently."
---

Read the [repository guide](../../AGENTS.md), [handoff instructions](../../docs/agent-workflows.md), and [recording recovery regressions](../../docs/recording-recovery.md). Use the contract review skill on the specified diff. Follow the registered gate or writer across every format (JSON, legacy and new converted v1 protobuf, legacy and new native v2) and every consumer (SQLite/Statistics, v1 export, playback decoders, Units/ORBAT/FPS/movement analysis, and all shared-layout dashboard tabs). Return severity, file and line, triggering input, concrete consequence, and remaining checks. Work read-only. Keep the assignment local and return it to the coordinator.
