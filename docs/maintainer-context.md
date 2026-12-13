# Maintainer context

Contextual debt appears here when a route, fixture, or state transition shows what happens and the reason is hard to recover. A migration cleanup can pass normal startup tests yet let a failed row scan rename one recording and advance the database version. The [owning migration](../internal/server/operation.go) and `filename-migration` case preserve the reason and the failing input.

## Before editing

Start with the [workflow evidence](context-evidence.md), the [streaming and storage contract](streaming-architecture.md), and the [operational verification runbook](operational-verification.md). Follow the affected input to its consumers, including SQLite, recording directories, UI decoders, and operator-facing status. Use the [testkit](testkit.md) to run the named case or locate its existing tests.

For upload publication, stream cleanup, or statistics backfill, read the [recording recovery regressions](recording-recovery.md). They document the failure sequences that passed normal-path tests and the checks that exercise those sequences.

For changes to a contract, boundary, failure path, or guard, capture the intended change, affected consumers or versions, constraints that must survive, and planned check before editing. Review the diff against four questions.

1. Does the rationale connect a recorded requirement or failure to the changed code?
2. Do the new dependencies and data flows fit the producer, consumer, and ownership boundaries?
3. Does a named check exercise the risk and observe the downstream state?
4. What happens on denied access, retries, partial success, cancellation, or restart where relevant?

Give a fresh reviewer the scope and evidence when independent review would materially help. See [roles and handoffs](agent-workflows.md).

## Update the reason with the change

Keep local rationale next to code, format and API requirements in their contract, and recovery steps in the runbook. For a lasting cross-component compatibility decision, record the scope, decision, evidence, affected consumers, and verification with the owning contract and link it from the changed surface. For a deliberate replacement, update affected checks and operator guidance together and link the superseded decision. Follow [Comment hygiene](comment-hygiene.md) when editing or removing explanatory text.

Record conflicting or missing evidence in [open evidence](context-evidence.md#open-evidence) with an owner and next action. Distinguish observed behavior from the reason it was originally chosen. A passing mock isolates a boundary. A deployed producer, provider, or proxy still needs its own acceptance evidence.
