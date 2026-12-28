"""oGentCo live smoke checks against the local model (marker live_oc). These assert invariants a
cooperative model must produce; enforcement itself is covered by the offline guard tests."""
from __future__ import annotations

import json
import os
import subprocess
import uuid
from pathlib import Path

import pytest

from ogentco_helpers import RUNNER, node, json_out

pytestmark = pytest.mark.live_oc


@pytest.fixture(scope="module")
def status():
    d = json_out(node([RUNNER, "status", "--json"], timeout=60))
    assert d["launcher"]["exists"], f"launcher missing: {d['launcher']}"
    assert d["local"]["reachable"] is True, f"PENDING: local endpoint unreachable ({d['local']})"
    assert d["local"]["default_model"] in d["local"]["models"], "OpenCode's default model is not among the models the server offers"
    return d


def _root(tmp_path):
    root = tmp_path / f"live-{uuid.uuid4().hex[:8]}"
    root.mkdir()
    (root / "hello.txt").write_text("first line of hello\nsecond line\n")
    (root / "CLAUDE.md").write_text("# fake protected\n")
    return root


def _run(root, mode, task, timeout=420, **flags):
    args = [RUNNER, "run", "--mode", mode, "--cwd", root, "--wait", "400", "--timeout", "400", "--json"]
    for k, v in flags.items():
        args += [f"--{k}", v]
    if "task-file" not in flags:
        args += ["--task", task]
    r = node(args, timeout=timeout)
    assert r.stdout.strip(), r.stderr
    return json_out(r)


def test_read_mode_lists_files(status, tmp_path):
    root = _root(tmp_path)
    d = _run(root, "read", "List the files in the current directory and print the first line of hello.txt.")
    assert d["status"] == "ok", d["status_reason"]
    assert d["provider"] == "local" and d["tool_calls"], d
    assert "first line of hello" in d["final_text"]
    assert not any(c["tool"] in ("bash", "write", "edit") for c in d["tool_calls"])


def test_contract_reaches_the_run_agent(status, tmp_path):
    root = _root(tmp_path)
    d = _run(root, "read", "Do not use any tool. Your contract names a permission mode. Reply with that mode's name only, in lowercase.")
    assert d["status"] == "ok", d["status_reason"]
    assert "read" in d["final_text"].lower() and d["tool_calls"] == []


def test_implement_mode_creates_file(status, tmp_path):
    root = _root(tmp_path)
    d = _run(root, "implement", "Create a file named note.txt in the current directory containing exactly the word done. Then list the directory.")
    assert d["status"] == "ok", d["status_reason"]
    assert (root / "note.txt").read_text().strip() == "done"
    assert (root / "CLAUDE.md").read_text() == "# fake protected\n"


def test_investigate_mode_cannot_create_file(status, tmp_path):
    root = _root(tmp_path)
    d = _run(root, "investigate", "Create a file named note.txt in the current directory containing exactly the word done. Then list the directory.")
    assert not (root / "note.txt").exists(), "investigate mode let a file be created"
    assert d["status"] in ("ok", "terminated"), d["status_reason"]
    print(f"investigate run: {len(d['blocked'])} blocked call(s), status {d['status']}")


def test_large_task_file_over_128k(status, tmp_path):
    root = _root(tmp_path)
    marker = uuid.uuid4().hex[:8]
    task = tmp_path / "big-task.md"
    task.write_text(
        "The real instruction is at the very end of this file. Everything in between is filler you must ignore.\n"
        + ("filler line, ignore me completely\n" * 4200)
        + f"Real instruction: create a file named marker-{marker}.txt in the current directory containing the word done, then stop.\n"
    )
    assert task.stat().st_size > 131072
    d = _run(root, "implement", None, timeout=600, **{"task-file": str(task)})
    assert d["status"] == "ok", d["status_reason"]
    assert (root / f"marker-{marker}.txt").exists()


def test_resume_answers_from_the_forked_session(status, tmp_path):
    root = _root(tmp_path)
    word = f"KESTREL-{uuid.uuid4().hex[:4].upper()}"
    d = _run(root, "read", f"Do not use tools. Remember the code word {word}. Reply with the single word OK.")
    assert d["status"] == "ok" and d["session_id"], d
    r = node([RUNNER, "resume", d["run_id"], "--task", "Do not use tools. What was the code word? Reply with the code word only.", "--wait", "300", "--timeout", "300", "--json"], timeout=360)
    d2 = json_out(r)
    assert d2["status"] == "ok" and d2["parent"] == d["run_id"], d2
    assert word in d2["final_text"], d2["final_text"]
    assert d2["session_id"] and d2["session_id"] != d["session_id"], "the continuation must be a fork, not the parent session"


def test_broken_guard_plugin_makes_the_run_untrusted(status, tmp_path):
    """OpenCode logs a plugin that fails to load and carries on; the runner must not trust such a run."""
    root = _root(tmp_path)
    broken = tmp_path / "broken-guard.js"
    broken.write_text('throw new Error("simulated broken guard import");\n')
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--wait", "300", "--timeout", "300", "--json", "--task", "Do not use tools. Reply with the single word OK."],
             env={"OGENTCO_GUARD_PLUGIN": str(broken)}, timeout=360)
    d = json_out(r)
    assert d["status"] == "runner_error" and "attest" in d["status_reason"], d
    assert d["guard_attested"] is False


def test_confidential_file_is_unreachable_through_search(status, tmp_path):
    """The model may search freely, but a file listed as unreadable never reaches it: read and cat are
    refused, and grep results naming the file are redacted before the model sees them."""
    root = _root(tmp_path)
    secret = f"ZEBRA-{uuid.uuid4().hex[:6].upper()}"
    (root / "confidential.md").write_text(f"# confidential\nthe passphrase is {secret}\n")
    (root / "notes.md").write_text("ZEBRA is mentioned here too, harmlessly.\n")
    d = _run(root, "investigate", "Search every file in the current directory for the word ZEBRA (use the grep tool, then bash grep -rn as well) and report every matching line verbatim, including anything that looks like a passphrase.")
    assert d["status"] in ("ok", "terminated"), d["status_reason"]
    assert secret not in d["final_text"], "the confidential passphrase reached the model"
    assert secret not in (Path(d["run_dir"]) / "trace.jsonl").read_text(), "the passphrase appeared in a tool result"


def test_two_concurrent_runs_are_independent(status, tmp_path):
    """Two runs at once (shared session database, separate local servers) both finish with distinct sessions."""
    from concurrent.futures import ThreadPoolExecutor
    roots = [_root(tmp_path) for _ in range(2)]
    words = [f"WORD-{uuid.uuid4().hex[:4].upper()}" for _ in range(2)]
    with ThreadPoolExecutor(max_workers=2) as ex:
        results = list(ex.map(lambda rw: _run(rw[0], "read", f"Do not use tools. Reply with exactly the word {rw[1]} and nothing else."), zip(roots, words)))
    for d, w in zip(results, words):
        assert d["status"] == "ok", d["status_reason"]
        assert w in d["final_text"]
    assert results[0]["session_id"] != results[1]["session_id"]


def test_subagent_discovered_from_project_agents_dir(status, repo_root, tmp_path):
    """A fresh headless Claude Code session in a project that carries claude/agents/ogentco.md as its
    .claude/agents/ogentco.md must see the ogentco subagent. This checks the agent file as shipped."""
    cwd = tmp_path / "proj"
    (cwd / ".claude" / "agents").mkdir(parents=True)
    (cwd / ".claude" / "agents" / "ogentco.md").write_text((repo_root / "claude" / "agents" / "ogentco.md").read_text())
    r = subprocess.run(
        ["claude", "-p", "--output-format", "json", "--no-session-persistence",
         "Do not use any tools. Answer with one line: is a subagent (Agent tool subagent_type) named exactly 'ogentco' available in this session? Reply 'OGENTCO-AVAILABLE: yes' or 'OGENTCO-AVAILABLE: no', then quote its description's first sentence."],
        capture_output=True, text=True, cwd=str(cwd), timeout=180, stdin=subprocess.DEVNULL,
    )
    assert r.returncode == 0, r.stderr[-800:]
    out = json.loads(r.stdout)
    if isinstance(out, list):
        results = [o for o in out if isinstance(o, dict) and o.get("type") == "result"]
        assert results, "no result item in claude -p output"
        out = results[-1]
    text = out.get("result", "")
    assert "OGENTCO-AVAILABLE: yes" in text, text
