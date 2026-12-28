"""Independent diff-review regressions. No OpenCode, model, or network access."""
import json
import os
from pathlib import Path
import subprocess
import time

import pytest
from ogentco_helpers import RUNNER, GUARD_PLUGIN, FAKE_OC, TRACE_OK, make_root, node, decide, json_out
from test_ogentco_guard import _run as guard_calls
from test_ogentco_supervisor import _env

pytestmark = pytest.mark.unit


def js(code, *, env=None, timeout=30):
    return node(['--input-type=module', '-e', f'import * as runner from {json.dumps(RUNNER.as_uri())};\n' + code], env=env, timeout=timeout)


@pytest.mark.parametrize('mode', ['implement', 'full'])
@pytest.mark.parametrize('command', ['printf x > alias.md', 'touch CLAUDE.md', 'uniq hello.txt CLAUDE.md', 'git diff --output=CLAUDE.md', 'git checkout -- CLAUDE.md', 'sort -oCLAUDE.md hello.txt', 'tree -oCLAUDE.md'])
def test_shell_protected_write_forms(tmp_path, mode, command):
    root = make_root(tmp_path)
    (root / 'alias.md').symlink_to(root / 'CLAUDE.md')
    assert not decide(mode, root, 'bash', {'command': command})['allow']


@pytest.mark.parametrize('command', ['printf x > ../outside/out', 'cp hello.txt ../outside/out', 'touch escape/out', 'uniq hello.txt ../outside/out', 'printf x > escape/../out'])
def test_shell_writes_use_root_boundary(tmp_path, command):
    root = make_root(tmp_path)
    assert not decide('implement', root, 'bash', {'command': command})['allow']
    assert decide('full', root, 'bash', {'command': command})['allow']
    assert decide('implement', root, 'bash', {'command': 'printf x > out', 'workdir': 'sub'})['allow']


@pytest.mark.parametrize('mode', ['investigate', 'implement', 'full'])
@pytest.mark.parametrize('command', ['cd .claude; cat auth.json', 'cd .git && printf x > config', 'env -C .claude cat auth.json', 'env --chdir=.git touch config'])
def test_shell_directory_changes_use_workdir(tmp_path, mode, command):
    root = make_root(tmp_path)
    assert not decide(mode, root, 'bash', {'command': command})['allow']


@pytest.mark.parametrize('mode', ['investigate', 'implement', 'full'])
@pytest.mark.parametrize('command', ['grep -rn SECRET .', 'rg SECRET .', 'git grep SECRET', 'cat *.md', 'head sub/*.md', 'cat "./"*.md', 'cat {hello,confidential}.md', 'grep --regexp=SECRET *.md', "grep -e '.*' .*", "sed -e '1p' *.md"])
def test_shell_implicit_content_paths_are_refused(tmp_path, mode, command):
    root = make_root(tmp_path)
    assert not decide(mode, root, 'bash', {'command': command})['allow']
    assert decide(mode, root, 'bash', {'command': 'grep SECRET hello.txt'})['allow']


def test_search_aliases_and_relative_filters(tmp_path):
    root = make_root(tmp_path)
    (root / 'confidential.md').write_text('SYNTHETIC_SECRET\n')
    (root / 'public notes.md').symlink_to(root / 'confidential.md')
    results, _, _ = guard_calls([
        {'tool': 'grep', 'args': {'path': str(root), 'pattern': 'SECRET'}, 'output': f'Found 2 matches\n{root}/public notes.md:\n  Line 1: SYNTHETIC_SECRET\n{root}/hello.txt:\n  Line 1: public content\n'},
        {'tool': 'grep', 'args': {'path': '.claude', 'pattern': 'SECRET'}, 'output': 'Found 1 matches\nauth.json:\n  Line 1: SYNTHETIC_SECRET\n'},
        {'tool': 'grep', 'args': {'path': '.claude', 'include': 'auth.json', 'pattern': 'SECRET'}},
    ], root, tmp_path, mode='read')
    assert 'SYNTHETIC_SECRET' not in results[0]['output'] and 'public content' in results[0]['output']
    assert 'SYNTHETIC_SECRET' not in results[1]['output']
    assert not results[2]['allow']


@pytest.mark.parametrize('tool', ['apply_patch', 'patch', 'multiedit', 'batch', 'unknown_writer'])
def test_full_has_no_unvalidated_writer(tmp_path, tool):
    root = make_root(tmp_path)
    assert not decide('full', root, tool, {'patchText': '*** Begin Patch\n*** Delete File: CLAUDE.md\n*** End Patch'})['allow']


def test_broken_plugin_never_enables_tools(tmp_path):
    root = make_root(tmp_path)
    broken = tmp_path / 'broken.mjs'
    broken.write_text('throw new Error("broken import");\n')
    effective = tmp_path / 'effective.json'
    r = node([RUNNER, 'run', '--cwd', root, '--mode', 'implement', '--task', 'x', '--wait', '20', '--json'],
             env=_env(tmp_path, OGENTCO_GUARD_PLUGIN=str(broken), FAKE_OC_EFFECTIVE_CONFIG=str(effective)))
    assert json_out(r)['status'] == 'runner_error'
    cfg = json.loads(effective.read_text())
    assert set(cfg['agent']['ogentco']['permission'].values()) == {'deny'}
    assert all(v is False for v in cfg['tools'].values())
    assert cfg['default_agent'] == 'ogentco' and cfg['agent']['ogentco']['disable'] is True


@pytest.mark.parametrize('missing', ['id', 'directory'])
def test_export_missing_identity_is_retried(tmp_path, missing):
    root = make_root(tmp_path)
    r = node([RUNNER, 'run', '--cwd', root, '--task', 'x', '--wait', '20', '--json'], env=_env(tmp_path, FAKE_OC_EXPORT_OMIT=missing))
    result = json_out(r)
    assert result['status'] == 'error' and result['provider'] is None
    assert (Path(result['run_dir']) / 'export.log').read_text().count('[attempt') == 2


@pytest.mark.parametrize('session', [
    {'info': {}, 'messages': []},
    {'info': {'id': 'wrong', 'directory': '/tmp'}, 'messages': []},
    {'info': {'id': 's', 'directory': '/tmp'}, 'messages': [{'info': {'role': 'assistant', 'finish': 'stop'}, 'parts': []}]},
])
def test_cached_export_is_validated(tmp_path, session):
    (tmp_path / 'session.json').write_text(json.dumps(session))
    r = js(f'console.log(JSON.stringify(await runner.exportSession("/nonexistent-launcher", "s", {json.dumps(str(tmp_path))}, {json.dumps(str(tmp_path))})));')
    result = json_out(r)
    assert result['session'] is None and result['error']


def test_unfinished_export_and_no_provider_cannot_be_ok():
    code = f'''import fs from 'node:fs';
const trace = fs.readFileSync({json.dumps(str(TRACE_OK))}, 'utf8');
const cases = [{{info: {{}}, messages: []}}, {{info: {{}}, messages: [{{info: {{role: 'assistant', providerID: 'local', modelID: 'm'}}, parts: []}}]}}];
console.log(JSON.stringify(cases.map(s => runner.parseTrace(trace, '', {{expect_provider: 'local'}}, s))));'''
    for result in json_out(js(code)):
        assert result['status'] == 'error'


def test_concurrent_dead_lock_reclaim_has_one_owner(tmp_path):
    (tmp_path / 'finalizing').write_text('999999 0\n')
    worker = tmp_path / 'worker.mjs'
    claims = tmp_path / 'claims'
    gate = tmp_path / 'gate'
    worker.write_text(f'''import fs from 'node:fs';
import {{ claimFinalize }} from {json.dumps(RUNNER.as_uri())};
// Force the old check/rename implementation to expose its stale-owner race.
const rename = fs.renameSync;
fs.renameSync = (...args) => {{ if (String(args[1]).endsWith('/finalizing')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150); return rename(...args); }};
while (!fs.existsSync({json.dumps(str(gate))})) await new Promise(r => setTimeout(r, 5));
if (claimFinalize({json.dumps(str(tmp_path))})) {{ fs.appendFileSync({json.dumps(str(claims))}, 'claimed\\n'); await new Promise(r => setTimeout(r, 700)); }}
''')
    procs = [subprocess.Popen(['node', str(worker)], stdout=subprocess.PIPE, stderr=subprocess.PIPE) for _ in range(6)]
    try:
        time.sleep(0.2)
        gate.touch()
        for proc in procs:
            _, err = proc.communicate(timeout=10)
            assert proc.returncode == 0, err
        assert claims.read_text().splitlines() == ['claimed']
    finally:
        for proc in procs:
            if proc.poll() is None: proc.kill()


def test_recovery_does_not_signal_reused_pid(tmp_path):
    unrelated = subprocess.Popen(['sleep', '60'], start_new_session=True)
    try:
        rd = tmp_path / 'runs' / 'reused'
        rd.mkdir(parents=True)
        meta = {'run_id': 'reused', 'mode': 'read', 'root': str(tmp_path), 'provider': 'local', 'started': '2026-01-01T00:00:00Z', 'supervisor_pid': 999999, 'opencode_pid': unrelated.pid, 'env': {}}
        (rd / 'meta.json').write_text(json.dumps(meta))
        (rd / 'procs.json').write_text(json.dumps({'opencode_pid': unrelated.pid, 'opencode_start': '0', 'descendants': []}))
        r = node([RUNNER, 'result', 'reused', '--json'], env=_env(tmp_path))
        assert json_out(r)['status'] == 'abandoned'
        assert unrelated.poll() is None, 'recovery killed the reused PID'
    finally:
        unrelated.kill(); unrelated.wait()


def test_recent_parent_failure_does_not_taint_current_turn():
    code = f'''import fs from 'node:fs';
const trace=fs.readFileSync({json.dumps(str(TRACE_OK))}, 'utf8');
const id=JSON.parse(trace.trim().split('\\n').at(-1)).part.messageID;
const now=Date.now();
const session={{info: {{}}, messages:[
{{info:{{id:'old',parentID:'old-user',role:'assistant',providerID:'local',modelID:'m',finish:'stop',error:{{name:'old error'}},time:{{created:now-1000}}}},parts:[]}},
{{info:{{id,parentID:'new-user',role:'assistant',providerID:'local',modelID:'m',finish:'stop',time:{{created:now}}}},parts:[]}}]}};
console.log(JSON.stringify(runner.parseTrace(trace,'',{{expect_provider:'local',started_ms:now}},session)));'''
    assert json_out(js(code))['status'] == 'ok'


def test_resume_rejects_unattested_parent(tmp_path):
    root = make_root(tmp_path)
    parent = json_out(node([RUNNER, 'run', '--cwd', root, '--task', 'x', '--wait', '20', '--json'], env=_env(tmp_path)))
    # Simulate a legacy run that acquired a session despite never loading its guard.
    # The new bootstrap itself fails before creating such a session.
    parent['guard_attested'] = False
    parent['status'] = 'runner_error'
    (Path(parent['run_dir']) / 'result.json').write_text(json.dumps(parent))
    r = node([RUNNER, 'resume', parent['run_id'], '--task', 'x', '--json'], env=_env(tmp_path))
    assert r.returncode == 2 and 'attested parent' in r.stderr


def test_resume_rejects_mismatched_parent_export(tmp_path):
    root = make_root(tmp_path)
    parent = json_out(node([RUNNER, 'run', '--cwd', root, '--task', 'x', '--wait', '20', '--json'], env=_env(tmp_path)))
    f = Path(parent['run_dir']) / 'session.json'
    session = json.loads(f.read_text()); session['info']['id'] = 'wrong'; f.write_text(json.dumps(session))
    r = node([RUNNER, 'resume', parent['run_id'], '--task', 'x', '--json'], env=_env(tmp_path))
    assert r.returncode == 2 and 'cannot be verified' in r.stderr


def test_dead_supervisor_exporter_is_stopped_on_recovery(tmp_path):
    root = make_root(tmp_path)
    pidfile = tmp_path / 'exporter.pid'
    launched = json_out(node([RUNNER, 'run', '--cwd', root, '--task', 'x', '--detach', '--json'],
                            env=_env(tmp_path, FAKE_OC_EXPORT_HANG='1', FAKE_OC_EXPORT_PID_FILE=str(pidfile))))
    rd = Path(launched['run_dir'])
    try:
        deadline = time.monotonic() + 15
        while not pidfile.exists() and time.monotonic() < deadline: time.sleep(0.05)
        assert pidfile.exists()
        exporter = int(pidfile.read_text())
        procs = json.loads((rd / 'procs.json').read_text())
        assert procs['exporter']['pid'] == exporter and procs['exporter']['start']
        meta = json.loads((rd / 'meta.json').read_text())
        os.kill(meta['supervisor_pid'], 9)
        r = node([RUNNER, 'result', launched['run_id'], '--wait', '20', '--json'], env=_env(tmp_path), timeout=40)
        assert json_out(r)['status'] == 'abandoned'
        deadline = time.monotonic() + 3
        while Path(f'/proc/{exporter}').exists() and time.monotonic() < deadline: time.sleep(0.05)
        assert not Path(f'/proc/{exporter}').exists(), 'exporter survived recovery'
    finally:
        if pidfile.exists():
            try: os.kill(int(pidfile.read_text()), 9)
            except ProcessLookupError: pass


def test_jsonc_merge_native_model_collision_and_unclosed_comment(tmp_path):
    cfg = tmp_path / 'config'; cfg.mkdir()
    (cfg / 'opencode.jsonc').write_text(json.dumps({'model':'local/vendor/native', 'provider':{'local':{'options':{'baseURL':'http://unused.invalid/v1'},'models':{'vendor/native':{}}}, 'vendor':{'models':{'other':{}}}}}))
    (cfg / 'opencode.json').write_text('{"model":"local/wrong","provider":{"local":{"options":{"timeout":99}}}}')
    root = make_root(tmp_path)
    r = node([RUNNER, 'plan', '--cwd', root, '--task', 'x', '--model', 'vendor/native'], env={'OGENTCO_OPENCODE_CONFIG_DIR':str(cfg)})
    d = json_out(r)
    assert d['model'] == 'vendor/native'
    default = json_out(node([RUNNER, 'plan', '--cwd', root, '--task', 'x'], env={'OGENTCO_OPENCODE_CONFIG_DIR':str(cfg)}))
    assert default['model'] == 'vendor/native'
    assert d['config']['provider']['local']['options'] == {'baseURL':'http://unused.invalid/v1', 'timeout':99}
    r = js('try { runner.parseJsonc(\'{"model":"local/x"} /* open\'); process.exit(1); } catch(e) { console.log(e.message); }')
    assert r.returncode == 0 and 'unterminated' in r.stdout


@pytest.mark.parametrize('behavior', ['hang', 'terminate'])
def test_missing_attestation_prevents_run_for_all_behaviors(tmp_path, behavior):
    root = make_root(tmp_path)
    r = node([RUNNER, 'run', '--cwd', root, '--task', 'x', '--timeout', '10', '--wait', '25', '--json'],
             env=_env(tmp_path, FAKE_OC_NO_GUARD='1', FAKE_OC_BEHAVIOR=behavior), timeout=40)
    result = json_out(r)
    assert result['status'] == 'runner_error' and result['guard_attested'] is False
    assert 'attested' in result['status_reason']


def test_failed_marker_write_keeps_tools_disabled(tmp_path):
    code = f"""import {{createHooks}} from {json.dumps((RUNNER.parent/'ogentco-guard-impl.mjs').as_uri())};
const cfg={{agent:{{ogentco:{{permission:{{'*':'deny'}}}}}},tools:{{write:false}}}};
try {{ await createHooks({{OGENTCO_MODE:'implement',OGENTCO_ROOT:{json.dumps(str(tmp_path))},OGENTCO_RUN_DIR:{json.dumps(str(tmp_path/'missing'/'run'))}}}).config(cfg); process.exit(1); }}
catch {{ console.log(JSON.stringify(cfg)); }}"""
    cfg = json_out(js(code))
    assert cfg['agent']['ogentco']['permission'] == {'*':'deny'} and cfg['tools']['write'] is False


def test_full_wrappers_cannot_hide_protected_writes(tmp_path):
    root = make_root(tmp_path)
    for command in ["env -S 'cp hello.txt CLAUDE.md'", 'sudo cp hello.txt CLAUDE.md']:
        assert not decide('full', root, 'bash', {'command': command})['allow']


@pytest.mark.parametrize('command', ["grep '[a-z]' hello.txt", "grep -e '[a-z]' hello.txt", "jq '.[]' hello.txt", "sed -n '/[a-z]/p' hello.txt"])
def test_quoted_program_syntax_is_not_a_file_glob(tmp_path, command):
    root = make_root(tmp_path)
    assert decide('investigate', root, 'bash', {'command': command})['allow']
    assert not decide('investigate', root, 'bash', {'command': "grep '.*' .*"})['allow']
