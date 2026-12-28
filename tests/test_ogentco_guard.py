"""oGentCo guard plugin: exact tool calls through the real tool.execute.before hook, no model."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from ogentco_helpers import HARNESS, GUARD_PLUGIN, RUNTIME, make_root, node

pytestmark = pytest.mark.unit


def _run(calls, root, tmp_path, mode="investigate", terminate_after=None, run_dir=None):
    f = tmp_path / "calls.jsonl"
    f.write_text("\n".join(json.dumps(c) for c in calls) + "\n")
    log = tmp_path / "policy.jsonl"
    term = tmp_path / "terminate"
    args = [HARNESS, "--mode", mode, "--root", root, "--log", log, "--terminate-file", term, "--calls", f]
    if terminate_after:
        args += ["--terminate-after", terminate_after]
    if run_dir:
        args += ["--run-dir", run_dir]
    r = node(args, check=True)
    out = [json.loads(l) for l in r.stdout.splitlines() if l.strip()]
    logs = [json.loads(l) for l in log.read_text().splitlines() if l.strip()] if log.exists() else []
    return out, logs, term


def test_plugin_file_is_glue_over_the_implementation():
    text = GUARD_PLUGIN.read_text()
    assert "ogentco-guard-impl.mjs" in text and "createHooks" in text and "export const" in text
    assert (RUNTIME / "scripts" / "ogentco-guard-impl.mjs").exists()
    assert json.loads((RUNTIME / "plugin" / "package.json").read_text()) == {"type": "module"}


def test_block_allow_and_log(tmp_path):
    root = make_root(tmp_path)
    out, logs, term = _run([
        {"tool": "write", "callID": "c1", "args": {"filePath": "x.txt", "content": "hi"}},
        {"tool": "read", "callID": "c2", "args": {"filePath": "hello.txt"}},
        {"tool": "bash", "callID": "c3", "args": {"command": "ls -la"}},
        {"tool": "bash", "callID": "c4", "args": {"command": "ls", "workdir": "/tmp"}},
    ], root, tmp_path)
    assert out[0]["allow"] is False and "oGentCo policy" in out[0]["reason"] and out[0]["terminate"] is False
    assert out[1] == {"allow": True} and out[2] == {"allow": True}
    assert out[3]["allow"] is False and "workdir" in out[3]["reason"]
    assert [l["allow"] for l in logs] == [False, True, True, False]
    assert logs[0]["tool"] == "write" and logs[0]["tool_call_id"] == "c1" and logs[0]["gist"] == "x.txt"
    assert logs[3]["gist"] == "ls [workdir /tmp]"
    assert not term.exists()


def test_fifth_identical_refusal_terminates_and_writes_marker(tmp_path):
    root = make_root(tmp_path)
    call = {"tool": "write", "callID": "c", "args": {"filePath": "x.txt", "content": "hi"}}
    out, logs, term = _run([call] * 5, root, tmp_path)
    assert [o.get("terminate") for o in out] == [False, False, False, False, True]
    assert "keeps repeating" in out[4]["reason"]
    assert term.exists()
    info = json.loads(term.read_text())
    assert info["tool"] == "write" and info["count"] == 5
    assert logs[4]["repeat"] == 5 and logs[4].get("terminate") is True


def test_mixed_batch_still_writes_marker(tmp_path):
    root = make_root(tmp_path)
    blocked = {"tool": "write", "callID": "b", "args": {"filePath": "x.txt", "content": "hi"}}
    allowed = {"tool": "read", "callID": "a", "args": {"filePath": "hello.txt"}}
    out, _, term = _run([blocked, allowed, blocked, allowed, blocked], root, tmp_path, terminate_after=3)
    assert out[-1]["terminate"] is True and term.exists()
    assert out[1] == {"allow": True}


def test_different_inputs_count_separately(tmp_path):
    root = make_root(tmp_path)
    calls = [{"tool": "write", "callID": f"c{i}", "args": {"filePath": f"x{i}.txt", "content": "hi"}} for i in range(6)]
    out, _, term = _run(calls, root, tmp_path)
    assert all(o.get("terminate") is False for o in out)
    assert not term.exists()


def test_full_mode_still_refuses_protected_paths_and_question(tmp_path):
    root = make_root(tmp_path)
    out, _, _ = _run([
        {"tool": "write", "callID": "c1", "args": {"filePath": "CLAUDE.md", "content": "x"}},
        {"tool": "question", "callID": "c2", "args": {}},
        {"tool": "webfetch", "callID": "c3", "args": {"url": "http://example.test"}},
    ], root, tmp_path, mode="full")
    assert out[0]["allow"] is False and "protected" in out[0]["reason"]
    assert out[1]["allow"] is False and "headless" in out[1]["reason"]
    assert out[2] == {"allow": True}


def test_loading_the_plugin_writes_the_attestation_marker(tmp_path):
    root = make_root(tmp_path)
    rd = tmp_path / "run"
    rd.mkdir()
    out, _, _ = _run([{"tool": "read", "callID": "c1", "args": {"filePath": "hello.txt"}}], root, tmp_path, mode="read", run_dir=rd)
    assert out[0] == {"allow": True}
    marker = json.loads((rd / "guard.ready").read_text())
    assert marker["mode"] == "read" and marker["root"] == str(root) and marker["pid"] > 0


def test_search_output_naming_unreadable_files_is_redacted(tmp_path):
    root = make_root(tmp_path)
    grep_out = ("Found 3 matches\n"
                f"{root}/confidential.md:\n  Line 3: secret ZEBRA\n  Line 9: more ZEBRA\n"
                f"{root}/notes.md:\n  Line 1: ZEBRA here\n"
                f"{root}/.env:\n  Line 1: ZEBRA=1\n")
    out, _, _ = _run([
        {"tool": "grep", "callID": "g1", "args": {"pattern": "ZEBRA", "path": str(root)}, "output": grep_out},
        {"tool": "glob", "callID": "g2", "args": {"pattern": "**/*"}, "output": f"{root}/.env\n{root}/notes.md\n{root}/keys/server.pem\n"},
        {"tool": "grep", "callID": "g3", "args": {"pattern": "ZEBRA", "path": str(root), "include": "confidential.md"}},
        {"tool": "glob", "callID": "g4", "args": {"pattern": "*", "path": str(root / ".env")}},
        {"tool": "bash", "callID": "b1", "args": {"command": "ls"}, "output": f"{root}/.env\n"},
    ], root, tmp_path, mode="read")
    assert out[0]["allow"] is True and "secret ZEBRA" not in out[0]["output"] and "ZEBRA=1" not in out[0]["output"] and "ZEBRA here" in out[0]["output"]
    assert "were removed" in out[0]["output"]
    assert out[1]["output"].splitlines()[0] == f"{root}/notes.md" and ".pem" not in out[1]["output"]
    assert out[2]["allow"] is False and "not readable" in out[2]["reason"]
    assert out[3]["allow"] is False
    assert out[4]["allow"] is False  # bash is not available in read mode; its output is never touched


PATCH = """commit 1111111111111111111111111111111111111111
Author: A <a@example.test>

    change two files

diff --git a/.env b/.env
index 1111111..2222222 100644
--- a/.env
+++ b/.env
@@ -1,2 +1,2 @@
 USER=me
-KEY=old-synthetic
+KEY=new-synthetic
diff --git a/hello.txt b/hello.txt
index 3333333..4444444 100644
--- a/hello.txt
+++ b/hello.txt
@@ -1 +1 @@
-first
+second

commit 2222222222222222222222222222222222222222
Author: A <a@example.test>

    add notes

diff --git a/docs/confidential.md b/docs/confidential.md
new file mode 100644
index 0000000..5555555
--- /dev/null
+++ b/docs/confidential.md
@@ -0,0 +1 @@
+private-synthetic
"""


@pytest.mark.parametrize("mode", ["investigate", "implement", "full"])
def test_git_patches_leave_out_unreadable_files(tmp_path, mode):
    root = make_root(tmp_path)
    graph = "* commit 1\n| diff --git a/.env b/.env\n| @@ -0,0 +1 @@\n| +KEY=graph-synthetic\n| \n* commit 2\n"
    out, _, _ = _run([
        {"tool": "bash", "callID": "b1", "args": {"command": "git log -p"}, "output": PATCH},
        {"tool": "bash", "callID": "b2", "args": {"command": "git log -p --graph"}, "output": graph},
        {"tool": "bash", "callID": "b3", "args": {"command": "ls -la"}, "output": ".env\nhello.txt\n"},
    ], root, tmp_path, mode=mode)
    text = out[0]["output"]
    assert "synthetic" not in text and "+second" in text and "commit 2222222" in text and "were removed" in text
    assert "synthetic" not in out[1]["output"] and "* commit 2" in out[1]["output"]
    assert out[2]["output"] == ".env\nhello.txt\n"
