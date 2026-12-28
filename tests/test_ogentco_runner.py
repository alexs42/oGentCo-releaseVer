"""oGentCo runner: resolved command lines and inline config (plan), argument validation, status keys."""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from ogentco_helpers import RUNNER, GUARD_PLUGIN, make_root, node, json_out

pytestmark = pytest.mark.unit

READ = ["read", "glob", "grep", "list"]
ALL = READ + ["bash", "edit", "write", "patch", "multiedit", "apply_patch", "webfetch", "websearch", "codesearch", "task", "skill", "todowrite", "todoread", "lsp", "batch"]
EXPECTED_TOOLS = {
    "read": READ,
    "investigate": READ + ["bash"],
    "implement": READ + ["bash", "edit", "write"],
    "full": [t for t in ALL if t not in ("patch", "multiedit", "apply_patch", "batch")],
}


def _plan(root, *extra, env=None):
    e = {"OGENTCO_LAUNCHER": ""}
    e.update(env or {})
    e = {k: v for k, v in e.items() if v != ""}
    full = dict(os.environ)
    full.pop("OGENTCO_LAUNCHER", None)
    full.update(e)
    import subprocess
    r = subprocess.run(["node", str(RUNNER), "plan", "--cwd", str(root), *map(str, extra)], capture_output=True, text=True, env=full, stdin=subprocess.DEVNULL, timeout=60)
    return r


@pytest.mark.parametrize("mode", list(EXPECTED_TOOLS))
def test_plan_per_mode(tmp_path, mode):
    root = make_root(tmp_path)
    r = _plan(root, "--mode", mode, "--task", "do the thing")
    assert r.returncode == 0, r.stderr
    d = json_out(r)
    args = d["args"]
    assert d["mode"] == mode and d["root"] == str(root) and d["provider"] == "local" and d["cloud"] is False
    assert d["tools"] == EXPECTED_TOOLS[mode]
    assert args[:5] == ["run", "--format", "json", "--agent", "ogentco"]
    assert args[args.index("-m") + 1].startswith("local/")
    assert args[args.index("--title") + 1] == "<run-id>"
    assert "--pure" not in args and "--session" not in args and "--auto" not in args
    assert args[-3] == "--file=<run>/task.md" and args[-2] == "--" and "task.md" in args[-1]
    bootstrap = d["config"]
    assert set(bootstrap["agent"]["ogentco"]["permission"].values()) == {"deny"}
    assert all(v is False for v in bootstrap["tools"].values())
    assert bootstrap['agent']['ogentco']['disable'] is True and bootstrap['default_agent'] == 'ogentco'
    code = f"import {{OGentCoGuard}} from {json.dumps(GUARD_PLUGIN.as_uri())}; const c={json.dumps(bootstrap)}; const h=await OGentCoGuard(); await h.config(c); console.log(JSON.stringify(c));"
    cfg = json_out(node(["--input-type=module", "-e", code], env={"OGENTCO_MODE": mode, "OGENTCO_ROOT": str(root)}))
    assert cfg["plugin"] == [GUARD_PLUGIN.as_uri()]
    assert cfg["instructions"] == ["<run>/contract.md"]
    perm = cfg["agent"]["ogentco"]["permission"]
    assert cfg["agent"]["ogentco"]["mode"] == "primary"
    assert "ask" not in perm.values(), perm
    assert perm["external_directory"] == "allow" and perm["doom_loop"] == "allow" and perm["read"] == "allow" and perm["question"] == "deny"
    assert perm["edit"] == ("allow" if mode in ("implement", "full") else "deny")
    assert perm["bash"] == ("deny" if mode == "read" else "allow")
    assert perm["webfetch"] == perm["task"] == perm["skill"] == ("allow" if mode == "full" else "deny")
    disabled = {k for k, v in cfg["tools"].items() if v is False}
    assert disabled == (set(ALL) - set(EXPECTED_TOOLS[mode])) | {"question"}
    assert cfg["enabled_providers"] == ["local"] and cfg["model"].startswith("local/") and cfg["small_model"] == cfg["model"]
    assert cfg["share"] == "disabled" and cfg["snapshot"] is False and cfg["formatter"] is False and cfg["lsp"] is False and cfg["shell"] == "/bin/bash"
    agent = cfg["agent"]["ogentco"]
    assert agent["disable"] is False and agent["steps"] == 500 and agent["model"] == cfg["model"]
    assert perm["todowrite"] == ("allow" if mode == "full" else "deny")
    assert "local" in cfg.get("provider", {}) and cfg["provider"]["local"]["options"]["baseURL"], "the provider definition is frozen from the trusted global config"
    env = d["env"]
    assert env["OGENTCO_MODE"] == mode and env["OGENTCO_ROOT"] == str(root)
    assert set(env) == {"OPENCODE_CONFIG_CONTENT", "OGENTCO_MODE", "OGENTCO_ROOT", "OGENTCO_RUN_DIR", "OGENTCO_POLICY_LOG", "OGENTCO_TERMINATE_FILE", "OGENTCO_TERMINATE_AFTER", "OGENTCO_POLICY_FILE"}
    assert json.loads(env["OPENCODE_CONFIG_CONTENT"]) == bootstrap
    assert f"Permission mode: {mode}." in d["contract"]
    assert "forbids the action itself, not merely the tool" in d["contract"]
    assert d["timeout"] == 3600 and d["wait"] == 540


def test_plan_read_only_modes_say_so(tmp_path):
    root = make_root(tmp_path)
    for mode in ("read", "investigate"):
        d = json_out(_plan(root, "--mode", mode, "--task", "x"))
        assert "Do not change any file or repository state" in d["contract"]
    d = json_out(_plan(root, "--mode", "implement", "--task", "x"))
    assert "only under the workspace root" in d["contract"] and "working directory under it" in d["contract"]


def test_cloud_selects_cloud_launcher_and_enables_the_provider(tmp_path):
    root = make_root(tmp_path)
    d = json_out(_plan(root, "--mode", "investigate", "--task", "x", "--cloud"))
    assert d["cloud"] is True and d["provider"] == "openrouter"
    assert d["args"][d["args"].index("-m") + 1].startswith("openrouter/")
    cfg = d["config"]
    assert cfg["enabled_providers"] == ["local", "openrouter"] and cfg["model"].startswith("openrouter/") and cfg["agent"]["ogentco"]["model"] == cfg["model"]
    assert any("openrouter" in w.lower() for w in d["warnings"])


def test_model_provider_mismatch_refused(tmp_path):
    root = make_root(tmp_path)
    r = _plan(root, "--mode", "investigate", "--task", "x", "--model", "openrouter/anthropic/claude-opus-5")
    assert r.returncode == 2 and "names provider 'openrouter'" in r.stderr
    r = _plan(root, "--mode", "investigate", "--task", "x", "--cloud", "--model", "local/foo")
    assert r.returncode == 2
    d = json_out(_plan(root, "--mode", "investigate", "--task", "x", "--model", "local/some-model"))
    assert d["model"] == "some-model"
    # a native model id carries a slash of its own; only a known provider name is a prefix
    d = json_out(_plan(root, "--mode", "investigate", "--task", "x", "--model", "example-org/example-model"))
    assert d["model"] == "example-org/example-model" and d["args"][d["args"].index("-m") + 1] == "local/example-org/example-model"


def test_validation_errors(tmp_path):
    root = make_root(tmp_path)
    r = _plan(root, "--mode", "bogus", "--task", "x")
    assert r.returncode == 2 and "unknown mode 'bogus'" in r.stderr
    r = _plan(tmp_path / "nope", "--mode", "read", "--task", "x")
    assert r.returncode == 2 and "does not exist" in r.stderr
    r = _plan(root, "--mode", "read")
    assert r.returncode == 2 and "a task is required" in r.stderr
    r = _plan(root, "--mode", "read", "--task-file", str(tmp_path / "missing.md"))
    assert r.returncode == 2 and "cannot read --task-file" in r.stderr


def test_large_task_file_accepted(tmp_path):
    root = make_root(tmp_path)
    big = tmp_path / "big.md"
    big.write_text("instruction at top\n" + ("filler line that pads the task well past the argument limit\n" * 4000) + "instruction at bottom\n")
    assert big.stat().st_size > 200_000
    d = json_out(_plan(root, "--mode", "read", "--task-file", str(big)))
    assert d["task_bytes"] == big.stat().st_size
    assert d["task_head"].startswith("instruction at top")


def test_default_model_comes_from_a_jsonc_config(tmp_path):
    """The default model is read from OpenCode's commented config; a config whose default is on another
    provider still yields the local provider's first model, with a warning."""
    cfgdir = tmp_path / "occfg"
    cfgdir.mkdir()
    (cfgdir / "opencode.jsonc").write_text('// comment\n{\n  "$schema": "x", /* block */\n  "model": "local/model-a",\n  "provider": {"local": {"options": {"baseURL": "http://h:1/v1"}, "models": {"model-a": {}, "model-b": {}}}},\n}\n')
    root = make_root(tmp_path)
    d = json_out(_plan(root, "--mode", "read", "--task", "x", env={"OGENTCO_OPENCODE_CONFIG_DIR": str(cfgdir)}))
    assert d["model"] == "model-a" and d["warnings"] == []
    assert d["config"]["provider"]["local"]["options"]["baseURL"] == "http://h:1/v1", "the frozen provider comes from the trusted global config"
    (cfgdir / "opencode.jsonc").write_text('{"model": "openrouter/x", "provider": {"local": {"options": {"baseURL": "http://h:1/v1"}, "models": {"model-b": {}}}}}\n')
    d = json_out(_plan(root, "--mode", "read", "--task", "x", env={"OGENTCO_OPENCODE_CONFIG_DIR": str(cfgdir)}))
    assert d["model"] == "model-b" and any("not on 'local'" in w for w in d["warnings"])
    (cfgdir / "opencode.jsonc").write_text('{"model": "openrouter/x"}\n')
    r = _plan(root, "--mode", "read", "--task", "x", env={"OGENTCO_OPENCODE_CONFIG_DIR": str(cfgdir)})
    assert r.returncode == 2 and "no model" in r.stderr


def test_status_json_keys():
    r = node([RUNNER, "status", "--json"], env={"OGENTCO_SKIP_PROBE": "1"})
    d = json_out(r)
    for k in ("launcher", "cloud_launcher", "opencode_version", "guard", "policy", "node", "opencode_config", "local", "runs_dir", "modes", "ready"):
        assert k in d, k
    assert d["opencode_version"] == "1.18.31-fake"
    assert d["local"]["skipped"] is True and d["local"]["provider"] == "local"
    assert d["guard"]["path"] == str(GUARD_PLUGIN) and d["guard"]["exists"] is True
    assert set(d["modes"]) == {"read", "investigate", "implement", "full"}


def test_usage_and_unknown_subcommand():
    r = node([RUNNER])
    assert r.returncode == 0 and "usage:" in r.stdout
    r = node([RUNNER, "bogus"])
    assert r.returncode == 2
