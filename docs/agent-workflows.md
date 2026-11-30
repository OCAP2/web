# Agent roles and handoffs

Delegate when separate context or independent work improves the result. Use one role for each bounded question. Load the project role when available or give the child those instructions in its brief.

| Role | Use for | Edit scope | Return |
| --- | --- | --- | --- |
| [`explorer`](../.agents/agents/explorer.md) | Trace a recording, stream, map, or release path | Read-only | Entry point, consumers, durable effects, source and history evidence, missing checks |
| [`worker`](../.agents/agents/worker.md) | Implement an agreed change | Files named in the assignment | Changed files, checks and outcomes, remaining integration |
| [`contract-reviewer`](../.agents/agents/contract-reviewer.md) | Review authentication, HTTP/wire shape, persisted formats, or UI consumers | Read-only | Findings with severity, file and line, triggering input, affected consumer and consequence |
| [`recovery-reviewer`](../.agents/agents/recovery-reviewer.md) | Review a retry, cancellation, concurrent writer, restart, or partial failure | Read-only | Failure sequence, ownership and durable outcome, source evidence and verification gap |

Give the child the role and goal, repository and pinned revision, exact files or diff including untracked files, relevant rules, preserved constraints, authorized checks, and a stopping point. For review, provide the contract and inputs so the reviewer can trace the behavior independently.

Assign workers disjoint files. Keep shared schemas, routes used by several workstreams, dependency files, and final wiring with the coordinator unless the whole boundary has one explicitly assigned owner. Resolve overlap with the coordinator before editing. Use local synthetic inputs and define writes narrowly. Subagents hand findings back to the coordinator, who checks them against source, integrates edits, runs the final checks, and reports remaining evidence.

## Go source navigation

Use `rg` to find the entry point, then use `go list` for package and build context and `go doc` for the API contract. When gopls is available, run `gopls definition file.go:line:column` and `gopls references -d file.go:line:column` at the identifier to trace Go callers. Use `gopls check file.go` for diagnostics before running the affected tests. Match the target build tags and CGO settings. For a route or a recording format, trace the web client and other producers separately because they cross the Go package boundary. [Go command](https://pkg.go.dev/cmd/go) · [gopls navigation](https://go.dev/gopls/features/navigation) · [gopls diagnostics](https://go.dev/gopls/features/diagnostics)

An assistant with gopls MCP already configured can use the same Go workspace, navigation, and diagnostics tools. The optional `gopls mcp` command uses a headless session with saved files. An attached IDE session can also see unsaved buffers. [gopls MCP](https://go.dev/gopls/features/mcp)

## Discovery and validation

Use the root [AGENTS.md](../AGENTS.md) for shared guidance and [`.agents/`](../.agents) for skills and role briefs. Codex reads the root instructions and discovers the skills. When delegating in Codex, include the selected role in the brief. Antigravity discovers the roles in `.agents/agents/`.

Claude Code uses two relative Git symlinks. `CLAUDE.md` resolves to `AGENTS.md`, and `.claude` resolves to `.agents`. On Windows, use a checkout with Git's `core.symlinks=true` and permission to create symbolic links. If a checkout materialized the links as text files, enable symlinks and restore those two paths from the index.

Run `go test ./internal/agentdocs` and `git diff --check` when editing project guidance, roles, or skills.
