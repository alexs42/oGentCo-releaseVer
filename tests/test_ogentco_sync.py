"""Repository-to-installed integrity and the Claude-side files."""
from __future__ import annotations

import filecmp
from pathlib import Path

import pytest

from ogentco_helpers import RUNTIME, LIVE_RUNTIME

pytestmark = pytest.mark.sync

CLAUDE_HOME = Path.home() / ".claude"


def _payload_files():
    return sorted(p for p in RUNTIME.rglob("*") if p.is_file() and "__pycache__" not in p.parts)


def test_repository_skill_has_expected_files():
    names = {p.relative_to(RUNTIME).as_posix() for p in _payload_files()}
    assert {"SKILL.md", "scripts/ogentco.mjs", "scripts/ogentco-policy.mjs", "scripts/ogentco-guard-impl.mjs", "scripts/ogentco-guard-harness.mjs", "plugin/ogentco-guard.js", "plugin/package.json"} <= names


def test_every_repository_file_has_identical_installed_twin():
    assert LIVE_RUNTIME.is_dir(), f"{LIVE_RUNTIME} missing: run bash install.sh"
    missing, differing = [], []
    for p in _payload_files():
        rel = p.relative_to(RUNTIME)
        live = LIVE_RUNTIME / rel
        if not live.is_file():
            missing.append(rel.as_posix())
        elif not filecmp.cmp(p, live, shallow=False):
            differing.append(rel.as_posix())
    assert not missing and not differing, f"missing installed: {missing}; differing: {differing}"


def test_claude_side_files(repo_root):
    agent_src = repo_root / "claude" / "agents" / "ogentco.md"
    command_src = repo_root / "claude" / "commands" / "oGentCo.md"
    agent = agent_src.read_text()
    assert agent.startswith("---\nname: ogentco\n")
    assert "tools: Bash" in agent and "ogentco-runtime" in agent and "ogentco-runtime/scripts/ogentco.mjs" in agent
    command = command_src.read_text()
    assert 'subagent_type: "ogentco"' in command and "ogentco-runtime/scripts/ogentco.mjs" in command
    assert "allowed-tools: Bash(node:*), Agent" in command
    skill = (RUNTIME / "SKILL.md").read_text()
    assert skill.startswith("---\nname: ogentco-runtime\n")
    # when the Claude-side files are installed at user level they must match the repository
    for src, live in ((agent_src, CLAUDE_HOME / "agents" / "ogentco.md"), (command_src, CLAUDE_HOME / "commands" / "oGentCo.md")):
        if live.is_file():
            assert filecmp.cmp(src, live, shallow=False), f"{live} differs from {src}; run bash install.sh --all"
