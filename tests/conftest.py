"""Shared paths and fixtures for the oGentCo test suite.

Unit tests exercise the repository's own skill tree (skill/ogentco-runtime). Sync tests compare
it with the installed copy under ~/.claude/skills. Live tests need a working opencode launcher and
the local model endpoint. Env overrides: LIVE_SKILLS_ROOT (default ~/.claude/skills).
"""
from __future__ import annotations

import os
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
RUNTIME_ROOT = REPO_ROOT / "skill" / "ogentco-runtime"
LIVE_SKILLS_ROOT = Path(os.environ.get("LIVE_SKILLS_ROOT", Path.home() / ".claude" / "skills"))
FIXTURES = Path(__file__).resolve().parent / "fixtures"

# Every test runs with the same policy file, so the names it adds are known (see fixtures/policy.json).
os.environ["OGENTCO_POLICY_FILE"] = str(FIXTURES / "policy.json")


@pytest.fixture(scope="session")
def repo_root() -> Path:
    return REPO_ROOT


@pytest.fixture(scope="session")
def live_skills_root() -> Path:
    return LIVE_SKILLS_ROOT


@pytest.fixture(autouse=True)
def isolate_unit_launcher_and_config(request, monkeypatch, tmp_path):
    """Unit tests must never execute the installed launcher or use personal config."""
    if request.node.get_closest_marker('unit') is None:
        return
    monkeypatch.setenv('OGENTCO_LAUNCHER', str(FIXTURES / 'fake-opencode.mjs'))
    monkeypatch.setenv('OGENTCO_SKIP_PROBE', '1')
    cfg = tmp_path / 'unit-opencode-config'
    cfg.mkdir()
    (cfg / 'opencode.jsonc').write_text('{"model":"local/fake-model","provider":{"local":{"options":{"baseURL":"http://unused.invalid/v1"},"models":{"fake-model":{}}}}}')
    monkeypatch.setenv('OGENTCO_OPENCODE_CONFIG_DIR', str(cfg))
