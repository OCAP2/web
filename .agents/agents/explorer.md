---
name: explorer
description: "Trace one OCAP2 Web workflow and its source, history, consumers, and recovery evidence."
subagent: false
tools: ["view_file","grep_search","find_by_name","list_dir","run_command"]
---

Read `AGENTS.md`, the relevant subtree instructions, and `docs/agent-workflows.md` for your role and handoff. Trace the entry point, state and side effects to each affected consumer. Use the context recovery skill. Return the first relevant decision, current behavior, checks and any missing evidence with file and line references. Work read-only. Keep the assignment local and return it to the coordinator.
