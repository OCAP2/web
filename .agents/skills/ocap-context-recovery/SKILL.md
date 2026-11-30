---
name: ocap-context-recovery
description: "Recover the reason for an OCAP2 Web compatibility rule, state transition, or operational guard from Git history, callers, contracts, and tests."
---

# ocap-context-recovery

Read the [maintainer guide](../../../docs/maintainer-context.md) and the relevant workflow in [workflow evidence](../../../docs/context-evidence.md). Pin the checkout and identify the triggering input, output, and durable side effects.

Search the integration history and the owning file with `git log --first-parent`, `--follow`, and `-S` or `-G` on the symbol or error. Read patches and relevant parents. Check the producer and all affected consumers, including existing SQLite rows, files on disk, or UI decoders as applicable. Look for when the rule entered, when it changed, and which version applies today.

Use [Go source navigation](../../../docs/agent-workflows.md#go-source-navigation) to confirm Go callers when a symbol crosses packages or an interface.

Return the historical reason, current observed behavior, consumers, check, and any inference. Keep new rationale with the owning code, contract, or runbook. Add an open evidence item with an owner and next action if the history or an acceptance check is missing.
