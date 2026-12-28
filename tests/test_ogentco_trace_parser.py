"""oGentCo trace parser: a recorded run through OpenCode, and synthetic failure traces."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from ogentco_helpers import RUNNER, TRACE_OK, SESSION_OK, node, json_out

pytestmark = pytest.mark.unit


def _parse(trace_file, *extra):
    return json_out(node([RUNNER, "parse", trace_file, *extra], check=True))


def _events():
    return [json.loads(l) for l in TRACE_OK.read_text().splitlines() if l.strip()]


def _write(tmp_path, events, name="t.jsonl"):
    f = tmp_path / name
    f.write_text("\n".join(json.dumps(e) for e in events) + "\n")
    return f


def _session(tmp_path, provider="local", model="fake-model"):
    f = tmp_path / "session.json"
    f.write_text(json.dumps({"info": {"id": "s", "model": {"providerID": provider, "id": model}}, "messages": [
        {"info": {"role": "user"}, "parts": []},
        {"info": {"role": "assistant", "providerID": provider, "modelID": model, "finish": "stop"}, "parts": []}]}))
    return f


def test_recorded_run_parses_as_ok():
    d = _parse(TRACE_OK, "--session", SESSION_OK, "--expect-provider", "local")
    assert d["status"] == "ok" and d["status_reason"] == ""
    assert d["turns"] == 4 and d["stop_reason"] == "stop"
    assert [c["tool"] for c in d["tool_calls"]] == ["bash", "write", "bash"]
    assert all(c["is_error"] is False and c["blocked"] is False for c in d["tool_calls"])
    assert all(isinstance(c["duration_ms"], int) for c in d["tool_calls"])
    assert d["tool_counts"] == {"bash": 2, "write": 1}
    assert d["usage"] == {"input": 24627, "output": 489, "reasoning": 11, "total": 25127}
    assert d["model"] == "example-org/example-model" and d["provider"] == "local"
    assert d["session_id"] == "ses_f36fb961affe6SuomYL1vDms48"
    assert d["final_text"].startswith("Done.")
    assert d["incomplete_tool_calls"] == 0 and d["dropped_lines"] == 0 and d["errors"] == []
    assert d["failed_calls"] == 0 and d["native_denials"] == [] and d["export_error"] is None and d["export_problems"] == []
    assert all(c["exit_code"] == 0 for c in d["tool_calls"] if c["tool"] == "bash")
    assert d["tool_calls"][1]["gist"].endswith("csv-summary.js")


def test_without_session_export_provider_cannot_be_verified():
    d = _parse(TRACE_OK, "--expect-provider", "local")
    assert d["status"] == "error" and d["provider"] is None and d["model"] is None


def test_provider_mismatch_is_runner_error(tmp_path):
    d = _parse(TRACE_OK, "--session", _session(tmp_path, provider="openrouter"), "--expect-provider", "local")
    assert d["status"] == "runner_error" and "provider mismatch" in d["status_reason"]


def test_error_event_is_error(tmp_path):
    ev = _events()
    ev.append({"type": "error", "timestamp": 1, "sessionID": ev[0]["sessionID"], "error": {"name": "UnknownError", "data": {"message": "Unexpected server error. Check server logs for details.", "ref": "err_x"}}})
    d = _parse(_write(tmp_path, ev), "--exit-code", "1")
    assert d["status"] == "error" and "Unexpected server error" in d["status_reason"] and d["exit_code"] == 1


def test_auto_rejected_permission_is_error(tmp_path):
    ev = _events()
    # the second step's write is rejected and the run stops after that step, as OpenCode does headless
    i = next(i for i, e in enumerate(ev) if e["type"] == "tool_use" and e["part"]["tool"] == "write")
    ev[i]["part"]["state"] = {"status": "error", "input": ev[i]["part"]["state"]["input"], "error": "The user rejected permission to use this specific tool call.", "time": {"start": 1, "end": 2}}
    ev = ev[: i + 2]  # keep its step_finish (reason tool-calls), drop the rest
    d = _parse(_write(tmp_path, ev), "--exit-code", "0")
    assert d["status"] == "error" and "auto-rejected" in d["status_reason"] and "write" in d["status_reason"]


def test_run_ending_on_tool_calls_is_error(tmp_path):
    ev = _events()
    last_start = max(i for i, e in enumerate(ev) if e["type"] == "step_start")
    d = _parse(_write(tmp_path, ev[:last_start]), "--exit-code", "0")
    assert d["status"] == "error" and "still wanted tool calls" in d["status_reason"] and d["stop_reason"] == "tool-calls"


def test_nonzero_exit_with_clean_trace_is_error(tmp_path):
    d = _parse(_write(tmp_path, _events()), "--exit-code", "3")
    assert d["status"] == "error" and "exited with code 3" in d["status_reason"]


def test_unfinished_tool_call(tmp_path):
    ev = _events()
    i = max(i for i, e in enumerate(ev) if e["type"] == "tool_use")
    ev[i]["part"]["state"] = {"status": "running", "input": ev[i]["part"]["state"]["input"], "time": {"start": 1}}
    d = _parse(_write(tmp_path, ev))
    assert d["status"] == "error" and "never finished" in d["status_reason"]
    assert d["incomplete_tool_calls"] == 1
    assert any(c["is_error"] is None for c in d["tool_calls"])


def test_truncated_last_line_is_tolerated(tmp_path):
    text = TRACE_OK.read_text().rstrip("\n")
    lines = text.split("\n")
    lines[-1] = lines[-1][: len(lines[-1]) // 2]
    f = tmp_path / "trunc.jsonl"
    f.write_text("\n".join(lines) + "\n")
    d = _parse(f)
    assert d["dropped_lines"] == 1
    assert d["status"] == "error" and d["interrupted_assistant"] is True
    assert d["turns"] == 4


def test_tool_state_updates_pair_by_call_id_and_blocked_is_detected(tmp_path):
    ev = [
        {"type": "step_start", "sessionID": "s", "part": {"messageID": "m1", "type": "step-start"}},
        {"type": "tool_use", "sessionID": "s", "part": {"type": "tool", "tool": "read", "callID": "A", "state": {"status": "running", "input": {"filePath": "a.txt"}, "time": {"start": 1}}, "messageID": "m1"}},
        {"type": "tool_use", "sessionID": "s", "part": {"type": "tool", "tool": "bash", "callID": "B", "state": {"status": "completed", "input": {"command": "ls"}, "output": "ok", "time": {"start": 1, "end": 3}}, "messageID": "m1"}},
        {"type": "tool_use", "sessionID": "s", "part": {"type": "tool", "tool": "read", "callID": "A", "state": {"status": "error", "input": {"filePath": "a.txt"}, "error": "oGentCo policy (mode read): refused", "time": {"start": 1, "end": 5}}, "messageID": "m1"}},
        {"type": "step_finish", "sessionID": "s", "part": {"reason": "tool-calls", "tokens": {"input": 1, "output": 2, "reasoning": 0, "total": 3}, "messageID": "m1"}},
        {"type": "step_start", "sessionID": "s", "part": {"messageID": "m2", "type": "step-start"}},
        {"type": "text", "sessionID": "s", "part": {"messageID": "m2", "type": "text", "text": "part one, "}},
        {"type": "text", "sessionID": "s", "part": {"messageID": "m2", "type": "text", "text": "part two"}},
        {"type": "step_finish", "sessionID": "s", "part": {"reason": "stop", "tokens": {"input": 4, "output": 5, "reasoning": 1, "total": 10}, "messageID": "m2"}},
    ]
    d = _parse(_write(tmp_path, ev))
    assert [c["id"] for c in d["tool_calls"]] == ["A", "B"]
    assert d["tool_calls"][0]["is_error"] is True and d["tool_calls"][0]["blocked"] is True and d["tool_calls"][0]["duration_ms"] == 4
    assert d["tool_calls"][1]["is_error"] is False and d["tool_calls"][1]["blocked"] is False
    assert d["status"] == "ok" and d["usage"] == {"input": 5, "output": 7, "reasoning": 1, "total": 13}
    assert d["final_text"] == "part one, part two" and d["turns"] == 2


def test_no_step_is_error(tmp_path):
    d = _parse(_write(tmp_path, [{"type": "session.created", "sessionID": "s"}]))
    assert d["status"] == "error" and "no assistant step" in d["status_reason"]


def test_interrupted_step_is_error(tmp_path):
    ev = _events()
    ev.append({"type": "step_start", "sessionID": ev[0]["sessionID"], "part": {"messageID": "mx", "type": "step-start"}})
    d = _parse(_write(tmp_path, ev), "--exit-code", "0")
    assert d["status"] == "error" and "interrupted" in d["status_reason"] and d["interrupted_assistant"] is True


def test_signal_without_hint_is_error(tmp_path):
    d = _parse(_write(tmp_path, _events()), "--signal", "SIGKILL")
    assert d["status"] == "error" and "SIGKILL" in d["status_reason"] and d["signal"] == "SIGKILL"


def test_shell_exit_code_in_a_completed_part_marks_the_call_not_the_run(tmp_path):
    ev = _events()
    i = max(i for i, e in enumerate(ev) if e["type"] == "tool_use" and e["part"]["tool"] == "bash")
    ev[i]["part"]["state"]["metadata"] = {"output": "FAILED", "exit": 1, "truncated": False}
    d = _parse(_write(tmp_path, ev))
    assert d["status"] == "ok" and d["failed_calls"] == 1
    call = [c for c in d["tool_calls"] if c["tool"] == "bash"][-1]
    assert call["exit_code"] == 1 and call["failed"] is True and call["is_error"] is False


def test_native_rule_denial_is_recorded_not_fatal(tmp_path):
    ev = _events()
    i = next(i for i, e in enumerate(ev) if e["type"] == "tool_use" and e["part"]["tool"] == "write")
    ev[i]["part"]["state"] = {"status": "error", "input": ev[i]["part"]["state"]["input"], "error": "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [...]", "time": {"start": 1, "end": 2}}
    d = _parse(_write(tmp_path, ev))
    assert d["status"] == "ok" and len(d["native_denials"]) == 1 and d["native_denials"][0]["tool"] == "write"
    assert d["tool_calls"][1]["blocked"] is False and d["tool_calls"][1]["is_error"] is True


def test_export_error_hint_is_error(tmp_path):
    d = _parse(TRACE_OK, "--export-error", "export killed by SIGKILL (timeout)")
    assert d["status"] == "error" and "could not be verified" in d["status_reason"]


def test_export_with_assistant_error_or_pending_tool_is_error(tmp_path):
    f = tmp_path / "s1.json"
    f.write_text(json.dumps({"info": {"id": "s", "model": {"providerID": "local", "id": "m"}}, "messages": [
        {"info": {"role": "assistant", "id": "m9", "providerID": "local", "modelID": "m", "finish": "stop", "error": {"name": "ProviderError", "data": {"message": "boom"}}}, "parts": []}]}))
    d = _parse(TRACE_OK, "--session", f)
    assert d["status"] == "error" and "recorded an error" in d["status_reason"]
    f2 = tmp_path / "s2.json"
    f2.write_text(json.dumps({"info": {"id": "s", "model": {"providerID": "local", "id": "m"}}, "messages": [
        {"info": {"role": "assistant", "providerID": "local", "modelID": "m", "finish": "stop"}, "parts": [{"type": "tool", "tool": "bash", "callID": "c9", "state": {"status": "running", "input": {"command": "sleep 9"}}}]}]}))
    d = _parse(TRACE_OK, "--session", f2)
    assert d["status"] == "error" and "still running" in d["status_reason"]


def test_fork_boundary_ignores_the_parent_history(tmp_path):
    """A resumed run's export carries the parent's messages; only messages created after this run started are audited."""
    f = tmp_path / "s3.json"
    f.write_text(json.dumps({"info": {"id": "s", "model": {"providerID": "local", "id": "m"}}, "messages": [
        {"info": {"role": "assistant", "providerID": "openrouter", "modelID": "old", "finish": "stop", "time": {"created": 1000}, "error": {"name": "x"}}, "parts": []},
        {"info": {"role": "assistant", "providerID": "local", "modelID": "m", "id": _events()[-1]["part"]["messageID"], "finish": "stop", "time": {"created": 500000}}, "parts": []}]}))
    d = _parse(TRACE_OK, "--session", f, "--expect-provider", "local", "--started-ms", "400000")
    assert d["status"] == "ok" and d["provider"] == "local" and d["model"] == "m"
    d = _parse(TRACE_OK, "--session", f, "--expect-provider", "local")
    assert d["status"] == "runner_error" and "provider mismatch" in d["status_reason"]
