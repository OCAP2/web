"""Check repository agent roles, skill pointers, and relative guide links."""

import json
import re
import sys
import tomllib
from pathlib import Path
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parents[1]
ROLES = {"explorer", "worker", "contract-reviewer", "recovery-reviewer"}
SKILLS = {
    "ocap-context-recovery",
    "ocap-contract-review",
    "ocap-local-verification",
    "ocap-testkit",
}
GUIDES = (
    "AGENTS.md",
    "CLAUDE.md",
    "CONTRIBUTING.md",
    "docs/agent-workflows.md",
    "docs/comment-hygiene.md",
    "docs/context-evidence.md",
    "docs/maintainer-context.md",
    "docs/operational-verification.md",
    "testkit/README.md",
)
NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
LINK = re.compile(r"\[[^]\n]+\]\(([^()\s]+)\)")
HEADING = re.compile(r"^#{1,6} (.+?) *#*$", re.MULTILINE)


def frontmatter(path):
    """Read the scalar fields and JSON-style arrays used by our Markdown files."""
    first, header, body = path.read_text(encoding="utf-8").split("---\n", 2)
    if first or not header.strip() or not body.strip():
        raise ValueError("expected frontmatter at the top and Markdown below it")
    metadata = {}
    for line in header.splitlines():
        key, sep, value = line.partition(":")
        if not sep or key in metadata or not value.strip():
            raise ValueError(f"invalid or repeated metadata field {key!r}")
        value = value.strip()
        metadata[key] = json.loads(value) if value.startswith(('"', "[")) else value
    return metadata, body.strip()


def check_identity(metadata, name):
    if metadata.get("name") != name or not NAME.fullmatch(name) or len(name) > 64:
        raise ValueError(f"expected name {name!r}")
    description = metadata.get("description")
    if not isinstance(description, str) or not description.strip():
        raise ValueError("expected a description")
    return description


def check_roles():
    for directory, suffix in (
        (".codex/agents", ".toml"),
        (".claude/agents", ".md"),
        (".cursor/agents", ".md"),
        (".agents/agents", ".md"),
    ):
        found = {p.stem for p in (ROOT / directory).glob(f"*{suffix}")}
        if found != ROLES:
            yield f"{directory}: expected {sorted(ROLES)}, found {sorted(found)}"
    for name in sorted(ROLES):
        path = ROOT / ".codex" / "agents" / f"{name}.toml"
        try:
            meta = tomllib.loads(path.read_text(encoding="utf-8"))
            description = check_identity(meta, name)
            expected = meta["developer_instructions"].strip()
            if "docs/agent-workflows.md" not in expected:
                raise ValueError("missing handoff guide in role instructions")
            if name != "worker" and "Work read-only." not in expected:
                raise ValueError("missing read-only scope")
        except (OSError, ValueError, KeyError) as error:
            yield f"{path.relative_to(ROOT)}: {error}"
            continue
        for client in (".claude", ".cursor", ".agents"):
            path = ROOT / client / "agents" / f"{name}.md"
            try:
                meta, body = frontmatter(path)
                if check_identity(meta, name) != description or body != expected:
                    raise ValueError("role differs from the Codex definition")
                if name != "worker":
                    if client == ".cursor" and meta.get("readonly") != "true":
                        raise ValueError("missing Cursor read-only flag")
                    if client == ".claude" and meta.get("tools") != "Read, Grep, Glob, Bash":
                        raise ValueError("unexpected Claude Code review tools")
                    if client == ".agents" and set(meta.get("tools", ())) != {
                        "view_file", "grep_search", "find_by_name", "list_dir", "run_command",
                    }:
                        raise ValueError("unexpected Antigravity review tools")
            except (OSError, ValueError) as error:
                yield f"{path.relative_to(ROOT)}: {error}"


def check_skills():
    for client in (".agents", ".claude", ".cursor"):
        folder = ROOT / client / "skills"
        found = {path.parent.name for path in folder.glob("*/SKILL.md")}
        if found != SKILLS:
            yield f"{folder.relative_to(ROOT)}: expected {sorted(SKILLS)}, found {sorted(found)}"
    for name in sorted(SKILLS):
        path = ROOT / ".agents" / "skills" / name / "SKILL.md"
        try:
            meta, _ = frontmatter(path)
            description = check_identity(meta, name)
        except (OSError, ValueError) as error:
            yield f"{path.relative_to(ROOT)}: {error}"
            continue
        for client in (".claude", ".cursor"):
            path = ROOT / client / "skills" / name / "SKILL.md"
            try:
                meta, body = frontmatter(path)
                if check_identity(meta, name) != description:
                    raise ValueError("description differs from the maintained skill")
                pointer = f"Read and follow the [maintained skill](../../../.agents/skills/{name}/SKILL.md)."
                if body != pointer:
                    raise ValueError("expected a pointer to the maintained skill")
            except (OSError, ValueError) as error:
                yield f"{path.relative_to(ROOT)}: {error}"


def check_links():
    paths = [ROOT / guide for guide in GUIDES]
    for directory in ("internal", "pkg", "ui"):
        paths.extend(path for path in (ROOT / directory).glob("**/AGENTS.md")
                     if "node_modules" not in path.parts)
    for client in (".agents", ".claude", ".cursor"):
        paths.extend((ROOT / client).glob("skills/*/SKILL.md"))
    paths.append(ROOT / "internal/maptool/CLAUDE.md")
    for path in paths:
        if not path.is_file():
            yield f"{path.relative_to(ROOT)}: missing guide"
            continue
        body = path.read_text(encoding="utf-8")
        for target in LINK.findall(body):
            url = urlsplit(target)
            if url.scheme or url.netloc:
                continue
            dest = (path.parent / unquote(url.path)).resolve() if url.path else path
            if not dest.is_relative_to(ROOT) or not dest.exists():
                yield f"{path.relative_to(ROOT)}: missing local link {target}"
            elif url.fragment and dest.suffix == ".md":
                headings = HEADING.findall(dest.read_text(encoding="utf-8"))
                slugs = {re.sub(r"[^\w -]", "", h.lower()).replace(" ", "-") for h in headings}
                if unquote(url.fragment) not in slugs:
                    yield f"{path.relative_to(ROOT)}: missing heading for {target}"
        if path.name == "CLAUDE.md" and (body.strip() != "@AGENTS.md"
                                        or not (path.parent / "AGENTS.md").is_file()):
            yield f"{path.relative_to(ROOT)}: expected a sibling AGENTS.md import"


def main():
    errors = [*check_roles(), *check_skills(), *check_links()]
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"Validated {len(ROLES)} roles across 4 clients, {len(SKILLS)} skills, and guide links.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
