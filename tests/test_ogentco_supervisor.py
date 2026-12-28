"""oGentCo supervisor through the fake launcher: completion, timeout, tree kill, detach, abandonment, export, resume."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

from ogentco_helpers import RUNNER, FAKE_OC, TRACE_OK, make_root, node, json_out

pytestmark = pytest.mark.unit


def _env(tmp_path, **extra):
    e = {"OGENTCO_LAUNCHER": str(FAKE_OC), "OGENTCO_RUNS_DIR": str(tmp_path / "runs"), "FAKE_OC_TRACE": str(TRACE_OK), "FAKE_OC_BEHAVIOR": "replay"}
    e.update(extra)
    return e


def _run_dir(tmp_path, run_id):
    return tmp_path / "runs" / run_id


def _alive(pid):
    """True while the process runs. A killed orphan can stay in the table as a zombie until init collects it."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return False
    return stat.rsplit(")", 1)[1].split()[0] != "Z"


def test_replay_run_completes_with_artifacts(tmp_path):
    root = make_root(tmp_path)
    argv_file = tmp_path / "argv.json"
    r = node([RUNNER, "run", "--mode", "implement", "--cwd", root, "--task", "replay test", "--wait", "40", "--json"],
             env=_env(tmp_path, FAKE_OC_ARGV_FILE=str(argv_file)), timeout=90)
    assert r.returncode == 0, r.stderr
    d = json_out(r)
    assert d["status"] == "ok" and d["mode"] == "implement" and d["root"] == str(root)
    rd = _run_dir(tmp_path, d["run_id"])
    for f in ("task.md", "contract.md", "meta.json", "trace.jsonl", "stderr.log", "session.json", "result.json", "report.md", "exit", "heartbeat", "supervisor.log"):
        assert (rd / f).exists(), f
    assert (rd / "exit").read_text().strip() == "ok"
    assert [c["tool"] for c in d["tool_calls"]] == ["bash", "write", "bash"]
    assert d["provider"] == "local" and d["model"] == "fake-model" and d["session_id"].startswith("ses_fake_")
    assert d["guard_attested"] is True and d["export_error"] is None and (rd / "guard.ready").exists()
    report = (rd / "report.md").read_text()
    assert "status: ok" in report and "## Tool calls (3)" in report and "opencode session: ses_" in report
    seen = json.loads(argv_file.read_text())
    assert seen["env"]["OGENTCO_MODE"] == "implement" and seen["env"]["OGENTCO_ROOT"] == str(root)
    assert seen["cwd"] == str(root)
    assert seen["argv"][:5] == ["run", "--format", "json", "--agent", "ogentco"]
    assert seen["argv"][seen["argv"].index("--title") + 1] == d["run_id"]
    assert seen["argv"][-3] == f"--file={rd}/task.md"
    cfg = json.loads(seen["env"]["OPENCODE_CONFIG_CONTENT"])
    assert cfg["instructions"] == [str(rd / "contract.md")] and cfg["plugin"][0].startswith("file://")
    assert d["supervisor_pid"] and not _alive(d["supervisor_pid"])
    # the text form ends with the status line
    r2 = node([RUNNER, "result", d["run_id"]], env=_env(tmp_path))
    assert r2.stdout.rstrip().endswith(f"OGENTCO_RUN={d['run_id']} STATUS=ok")


def test_large_export_is_complete_when_exporter_exits_immediately(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "large export", "--wait", "40", "--json"],
             env=_env(tmp_path, FAKE_OC_EXPORT_PAD="400000"), timeout=90)
    d = json_out(r)
    assert d["status"] == "ok", d["status_reason"]
    assert r.returncode == 0 and d["provider"] == "local"
    session_file = _run_dir(tmp_path, d["run_id"]) / "session.json"
    assert session_file.stat().st_size > 400000
    assert json.loads(session_file.read_text())["info"]["padding"] == "x" * 400000


def test_export_from_another_provider_is_runner_error(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_PROVIDER="openrouter"), timeout=90)
    d = json_out(r)
    assert r.returncode == 1 and d["status"] == "runner_error" and "provider mismatch" in d["status_reason"]


def test_failed_export_means_the_provider_is_unverified(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_EXPORT_FAIL="1"), timeout=90)
    d = json_out(r)
    assert d["status"] == "error" and "export failed" in d["status_reason"] and d["provider"] is None
    rd = _run_dir(tmp_path, d["run_id"])
    assert not (rd / "session.json").exists() and (rd / "export.log").read_text().count("[attempt") == 2


def test_the_export_limit_can_be_set(tmp_path):
    """A finished task whose session cannot be exported in time is reported as an error that names the setting."""
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--cwd", root, "--task", "x", "--wait", "30", "--json"], env=_env(tmp_path, FAKE_OC_EXPORT_HANG="1", OGENTCO_EXPORT_TIMEOUT="1"), timeout=60)
    d = json_out(r)
    assert d["status"] == "error" and "within 1 s" in d["status_reason"] and "OGENTCO_EXPORT_TIMEOUT" in d["status_reason"], d["status_reason"]


def test_export_naming_another_session_or_directory_is_error(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_EXPORT_SID="ses_other"), timeout=90)
    d = json_out(r)
    assert d["status"] == "error" and "names session ses_other" in d["status_reason"]
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_EXPORT_DIR=str(tmp_path / "outside")), timeout=90)
    d = json_out(r)
    assert d["status"] == "error" and "belongs to directory" in d["status_reason"]


def test_run_without_guard_attestation_is_runner_error(tmp_path):
    """The plugin writes guard.ready when OpenCode loads it; a run without that marker is never trusted."""
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "implement", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_NO_GUARD="1"), timeout=90)
    d = json_out(r)
    assert r.returncode == 1 and d["status"] == "runner_error" and "never attested" in d["status_reason"] and d["guard_attested"] is False


def test_dead_finalizer_lock_is_reclaimed(tmp_path):
    runs = tmp_path / "runs"
    rd = runs / "20260101-000003-abcdef"
    rd.mkdir(parents=True)
    (rd / "task.md").write_text("x\n")
    (rd / "meta.json").write_text(json.dumps({"run_id": rd.name, "mode": "read", "root": str(tmp_path), "provider": "local", "model": "m", "launcher": "x", "started": "2026-01-01T00:00:00.000Z", "supervisor_pid": 999999, "env": {}}))
    (rd / "trace.jsonl").write_text(TRACE_OK.read_text().split("\n")[0] + "\n")
    (rd / "finalizing").write_text("999999 12345\n")  # a lock whose owner died mid-export
    r = node([RUNNER, "result", rd.name, "--json"], env=_env(tmp_path), timeout=60)
    d = json_out(r)
    assert d["status"] == "abandoned" and (rd / "exit").exists()
    assert (rd / "finalizing").read_text().split()[0] != "999999"


def test_recorded_tool_processes_are_stopped_on_recovery(tmp_path):
    """procs.json (persisted every heartbeat) lets result stop tool processes even when both the
    supervisor and opencode are gone."""
    import subprocess
    orphan = subprocess.Popen(["sleep", "300"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        stat = Path(f"/proc/{orphan.pid}/stat").read_text()
        start = stat[stat.rindex(")") + 2:].split(" ")[19]
        runs = tmp_path / "runs"
        rd = runs / "20260101-000004-abcdef"
        rd.mkdir(parents=True)
        (rd / "task.md").write_text("x\n")
        (rd / "meta.json").write_text(json.dumps({"run_id": rd.name, "mode": "read", "root": str(tmp_path), "provider": "local", "model": "m", "launcher": "x", "started": "2026-01-01T00:00:00.000Z", "supervisor_pid": 999999, "opencode_pid": 999998, "env": {}}))
        (rd / "trace.jsonl").write_text(TRACE_OK.read_text().split("\n")[0] + "\n")
        (rd / "procs.json").write_text(json.dumps({"opencode_pid": 999998, "descendants": [{"pid": orphan.pid, "start": start}]}))
        r = node([RUNNER, "result", rd.name, "--json"], env=_env(tmp_path), timeout=60)
        d = json_out(r)
        assert d["status"] == "abandoned"
        time.sleep(0.5)
        assert orphan.poll() is not None or not _alive(orphan.pid), "a recorded tool process survived recovery"
    finally:
        try:
            orphan.kill()
        except Exception:
            pass


def test_snapshot_is_persisted_while_running(tmp_path):
    root = make_root(tmp_path)
    pidfile = tmp_path / "child.pid"
    r = node([RUNNER, "run", "--mode", "investigate", "--cwd", root, "--task", "hang", "--timeout", "8", "--wait", "40", "--json"],
             env=_env(tmp_path, FAKE_OC_BEHAVIOR="hang", FAKE_OC_CHILD_PID_FILE=str(pidfile)), timeout=90)
    d = json_out(r)
    assert d["status"] == "timeout"
    procs = json.loads((_run_dir(tmp_path, d["run_id"]) / "procs.json").read_text())
    assert procs["opencode_pid"] == d["opencode_pid"] and any(e["pid"] == int(pidfile.read_text()) for e in procs["descendants"])


def test_timeout_kills_opencode_and_its_detached_grandchild(tmp_path):
    root = make_root(tmp_path)
    pidfile = tmp_path / "child.pid"
    t0 = time.time()
    r = node([RUNNER, "run", "--mode", "investigate", "--cwd", root, "--task", "hang", "--timeout", "3", "--wait", "40", "--json"],
             env=_env(tmp_path, FAKE_OC_BEHAVIOR="hang", FAKE_OC_CHILD_PID_FILE=str(pidfile)), timeout=90)
    d = json_out(r)
    assert d["status"] == "timeout" and "timeout" in d["status_reason"]
    assert time.time() - t0 < 30
    assert d["opencode_pid"] and not _alive(d["opencode_pid"])
    child = int(pidfile.read_text())
    time.sleep(0.5)
    assert not _alive(child), "the detached sleep spawned by the fake opencode survived the kill"
    assert (tmp_path / "runs" / d["run_id"] / "exit").read_text().strip() == "timeout"


def test_timeout_kills_a_grandchild_that_ignores_sigterm(tmp_path):
    root = make_root(tmp_path)
    pidfile = tmp_path / "child.pid"
    r = node([RUNNER, "run", "--mode", "investigate", "--cwd", root, "--task", "hang", "--timeout", "3", "--wait", "40", "--json"],
             env=_env(tmp_path, FAKE_OC_BEHAVIOR="hang-stubborn", FAKE_OC_CHILD_PID_FILE=str(pidfile)), timeout=90)
    d = json_out(r)
    assert d["status"] == "timeout"
    child = int(pidfile.read_text())
    time.sleep(0.5)
    assert not _alive(child), "a SIGTERM-ignoring grandchild survived; SIGKILL escalation did not reach it"


def test_zero_exit_after_error_trace_is_error(tmp_path):
    root = make_root(tmp_path)
    ev = [json.loads(l) for l in TRACE_OK.read_text().splitlines() if l.strip()]
    ev.append({"type": "error", "sessionID": ev[0]["sessionID"], "error": {"name": "UnknownError", "data": {"message": "upstream 500"}}})
    bad = tmp_path / "bad.jsonl"
    bad.write_text("\n".join(json.dumps(e) for e in ev) + "\n")
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_TRACE=str(bad)), timeout=90)
    d = json_out(r)
    assert r.returncode == 1 and d["status"] == "error" and d["exit_code"] == 0 and "upstream 500" in d["status_reason"]


def test_truncated_trace_still_finalizes(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_BEHAVIOR="truncated"), timeout=90)
    d = json_out(r)
    assert d["status"] == "error"
    assert d["dropped_lines"] == 1 and (tmp_path / "runs" / d["run_id"] / "exit").exists()


def test_missing_launcher_fails_before_starting(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x"], env=_env(tmp_path, OGENTCO_LAUNCHER=str(tmp_path / "nope")))
    assert r.returncode == 2 and "launcher not found" in r.stderr
    assert not (tmp_path / "runs").exists()


def test_unexecutable_launcher_is_runner_error(tmp_path):
    root = make_root(tmp_path)
    bad = tmp_path / "not-executable"
    bad.write_text("#!/bin/sh\necho hi\n")
    bad.chmod(0o644)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, OGENTCO_LAUNCHER=str(bad)), timeout=90)
    d = json_out(r)
    assert d["status"] == "runner_error" and "could not start" in d["status_reason"]


def test_detach_then_result_wait(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--detach"], env=_env(tmp_path))
    assert r.returncode == 0 and "STATUS=detached" in r.stdout
    run_id = [l for l in r.stdout.splitlines() if l.startswith("OGENTCO_RUN=")][0].split()[0].split("=")[1]
    r2 = node([RUNNER, "result", run_id, "--wait", "40", "--json"], env=_env(tmp_path), timeout=90)
    d = json_out(r2)
    assert d["status"] == "ok" and d["run_id"] == run_id
    r3 = node([RUNNER, "list", "--json"], env=_env(tmp_path))
    rows = json_out(r3)
    assert rows[0]["id"] == run_id and rows[0]["status"] == "ok"


def test_terminate_marker_stops_the_run(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "investigate", "--cwd", root, "--task", "x", "--timeout", "60", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_BEHAVIOR="terminate"), timeout=90)
    d = json_out(r)
    assert d["status"] == "terminated" and "repeated 5 times" in d["status_reason"]
    assert d["opencode_pid"] and not _alive(d["opencode_pid"])


def test_abandoned_run_is_finalized_by_result(tmp_path):
    runs = tmp_path / "runs"
    rd = runs / "20260101-000000-abcdef"
    rd.mkdir(parents=True)
    (rd / "task.md").write_text("x\n")
    (rd / "meta.json").write_text(json.dumps({"run_id": rd.name, "mode": "read", "root": str(tmp_path), "provider": "local", "model": "m", "launcher": "x", "started": "2026-01-01T00:00:00.000Z", "supervisor_pid": 999999, "env": {}}))
    (rd / "trace.jsonl").write_text(TRACE_OK.read_text().split("\n")[0] + "\n")
    r = node([RUNNER, "result", rd.name, "--json"], env=_env(tmp_path))
    d = json_out(r)
    assert d["status"] == "abandoned" and "supervisor" in d["status_reason"]
    assert (rd / "exit").read_text().strip() == "abandoned"


def test_abandoned_run_with_live_opencode_is_stopped(tmp_path):
    """A dead supervisor whose opencode is still alive: result must stop it before finalizing."""
    import subprocess
    orphan = subprocess.Popen(["sleep", "300"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        runs = tmp_path / "runs"
        rd = runs / "20260101-000001-abcdef"
        rd.mkdir(parents=True)
        (rd / "task.md").write_text("x\n")
        (rd / "meta.json").write_text(json.dumps({"run_id": rd.name, "mode": "read", "root": str(tmp_path), "provider": "local", "model": "m", "launcher": "x", "started": "2026-01-01T00:00:00.000Z", "supervisor_pid": 999999, "opencode_pid": orphan.pid, "opencode_start": Path(f"/proc/{orphan.pid}/stat").read_text().rsplit(")", 1)[1].split()[19], "env": {}}))
        (rd / "trace.jsonl").write_text(TRACE_OK.read_text().split("\n")[0] + "\n")
        r = node([RUNNER, "result", rd.name, "--json"], env=_env(tmp_path), timeout=60)
        d = json_out(r)
        assert d["status"] == "abandoned"
        time.sleep(0.5)
        assert orphan.poll() is not None or not _alive(orphan.pid), "the orphaned opencode process survived abandonment recovery"
        assert (rd / "finalizing").exists() and (rd / "exit").exists()
    finally:
        try:
            orphan.kill()
        except Exception:
            pass


def test_live_supervisor_with_live_opencode_is_not_abandoned(tmp_path):
    """A stale heartbeat alone must not trigger recovery while the supervisor and opencode are alive."""
    import subprocess
    sup = subprocess.Popen(["sleep", "60"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    oc = subprocess.Popen(["sleep", "60"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        runs = tmp_path / "runs"
        rd = runs / "20260101-000002-abcdef"
        rd.mkdir(parents=True)
        (rd / "task.md").write_text("x\n")
        (rd / "meta.json").write_text(json.dumps({"run_id": rd.name, "mode": "read", "root": str(tmp_path), "provider": "local", "model": "m", "launcher": "x", "started": "2026-01-01T00:00:00.000Z", "supervisor_pid": sup.pid, "supervisor_start": Path(f"/proc/{sup.pid}/stat").read_text().rsplit(")", 1)[1].split()[19], "opencode_pid": oc.pid, "opencode_start": Path(f"/proc/{oc.pid}/stat").read_text().rsplit(")", 1)[1].split()[19], "env": {}}))
        hb = rd / "heartbeat"
        hb.write_text("")
        os.utime(hb, (0, 0))  # ancient heartbeat
        r = node([RUNNER, "result", rd.name, "--wait", "1", "--json"], env=_env(tmp_path), timeout=60)
        d = json_out(r)
        assert d["status"] == "running", d
        assert not (rd / "exit").exists()
    finally:
        sup.kill(); oc.kill()


def test_detach_json_and_empty_list_json(tmp_path):
    r0 = node([RUNNER, "list", "--json"], env=_env(tmp_path))
    assert json_out(r0) == []
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--detach", "--json"], env=_env(tmp_path))
    d = json_out(r)
    assert d["status"] == "detached" and d["run_id"] and d["fetch"].startswith("node ")
    r2 = node([RUNNER, "result", d["run_id"], "--wait", "40", "--json"], env=_env(tmp_path), timeout=90)
    assert json_out(r2)["status"] == "ok"


def test_running_report_when_wait_expires(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--timeout", "30", "--wait", "1", "--json"], env=_env(tmp_path, FAKE_OC_BEHAVIOR="hang"), timeout=60)
    d = json_out(r)
    assert d["status"] == "running" and r.returncode == 0
    r2 = node([RUNNER, "result", d["run_id"], "--wait", "45", "--json"], env=_env(tmp_path), timeout=90)
    assert json_out(r2)["status"] == "timeout"


def test_resume_forks_the_parent_session(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "implement", "--cwd", root, "--task", "first", "--wait", "40", "--json"], env=_env(tmp_path), timeout=90)
    d = json_out(r)
    assert d["session_id"].startswith("ses_fake_")
    argv_file = tmp_path / "argv2.json"
    r2 = node([RUNNER, "resume", d["run_id"], "--task", "second", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_ARGV_FILE=str(argv_file)), timeout=90)
    d2 = json_out(r2)
    assert d2["session_id"] != d["session_id"]
    assert d2["status"] == "ok" and d2["parent"] == d["run_id"] and d2["mode"] == "implement" and d2["root"] == str(root)
    seen = json.loads(argv_file.read_text())
    argv = seen["argv"]
    assert argv[argv.index("--session") + 1] == d["session_id"] and "--fork" in argv, "resume must fork the parent session"
    assert argv[argv.index("--agent") + 1] == "ogentco"
    assert seen["env"]["OGENTCO_MODE"] == "implement" and seen["env"]["OGENTCO_ROOT"] == str(root)
    # the root is fixed by the parent: a different --cwd is refused; so are mode, backend and model changes
    other = tmp_path / "elsewhere"
    other.mkdir()
    r3 = node([RUNNER, "resume", d["run_id"], "--task", "third", "--cwd", str(other)], env=_env(tmp_path))
    assert r3.returncode == 2 and "keeps the parent run's root" in r3.stderr
    for flag in (["--mode", "full"], ["--cloud"], ["--model", "local/other"]):
        r3 = node([RUNNER, "resume", d["run_id"], "--task", "third", *flag], env=_env(tmp_path))
        assert r3.returncode == 2 and "keeps the parent run's mode" in r3.stderr, flag
    # a run whose trace recorded no session cannot be resumed
    nosess = tmp_path / "nosess.jsonl"
    nosess.write_text("\n".join(json.dumps({k: v for k, v in json.loads(l).items() if k != "sessionID"}) for l in TRACE_OK.read_text().splitlines() if l.strip()) + "\n")
    r4 = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_OC_TRACE=str(nosess)), timeout=90)
    d4 = json_out(r4)
    r5 = node([RUNNER, "resume", d4["run_id"], "--task", "fourth"], env=_env(tmp_path))
    assert r5.returncode == 2 and "no OpenCode session" in r5.stderr
