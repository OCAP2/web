# Agent roles and handoffs

Delegate when separate context or independent work improves the result. Use one role for each bounded question. The same briefs work in Codex, Claude Code, Cursor, and Antigravity. Use the client’s project role loader when available, or give a child the matching role instructions in its brief.

| Role | Use for | Edit scope | Return |
| --- | --- | --- | --- |
| `explorer` | Trace a recording, stream, map, or release path | Read-only | Entry point, consumers, durable effects, source and history evidence, missing checks |
| `worker` | Implement an agreed change | Files named in the assignment | Changed files, checks and outcomes, remaining integration |
| `contract-reviewer` | Review authentication, HTTP/wire shape, persisted formats, or UI consumers | Read-only | Findings with severity, file and line, triggering input, affected consumer and consequence |
| `recovery-reviewer` | Review a retry, cancellation, concurrent writer, restart, or partial failure | Read-only | Failure sequence, ownership and durable outcome, source evidence and verification gap |

Give the child the role and goal, repository and pinned revision, exact files or diff including untracked files, relevant rules, preserved constraints, authorized checks, and a stopping point. For review, provide the contract and inputs so the reviewer can trace the behavior independently.

Assign workers disjoint files. Keep shared schemas, routes used by several workstreams, dependency files, and final wiring with the coordinator unless the whole boundary has one explicitly assigned owner. Resolve overlap with the coordinator before editing. Use local synthetic inputs and define writes narrowly. Subagents hand findings back to the coordinator, who checks them against source, integrates edits, runs the final checks, and reports remaining evidence.

## Client files and validation

| Client | Project roles | Skill discovery |
| --- | --- | --- |
| Codex | [TOML](../.codex/agents) | [Canonical skills](../.agents/skills) |
| Claude Code | [Markdown](../.claude/agents) | [Skill pointers](../.claude/skills) |
| Cursor | [Markdown](../.cursor/agents) | [Skill pointers](../.cursor/skills) |
| Antigravity | [Markdown](../.agents/agents) | [Canonical skills](../.agents/skills) |

Role definitions link to this guide for the common handoff. Each skill body lives under `.agents/skills/`. Keep the client pointers' names and descriptions aligned. Run `python scripts/check_agent_workflows.py` with Python 3.11+ when changing project guidance, role files, or skills.
