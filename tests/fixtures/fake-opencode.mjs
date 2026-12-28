#!/usr/bin/env node
// Offline launcher: replay trace events, retain their session state, and import the
// configured guard. Exports never invent messages or timestamps at export time.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const sub = process.argv[2];
const store = process.env.FAKE_OC_SESSION_DIR || path.join(path.dirname(process.env.OGENTCO_RUNS_DIR || process.cwd()), 'fake-sessions');
const sessionFile = (id) => path.join(store, `${id}.json`);
if (sub === '--version') { console.log('1.18.31-fake'); process.exit(0); }
if (sub === 'export') {
  if (process.env.FAKE_OC_EXPORT_PID_FILE) fs.writeFileSync(process.env.FAKE_OC_EXPORT_PID_FILE, String(process.pid));
  if (process.env.FAKE_OC_EXPORT_HANG === '1') {
    process.on('SIGTERM', () => {});
    await new Promise(() => { setInterval(() => {}, 1000); });
  }
  if (process.env.FAKE_OC_EXPORT_FAIL === '1') { console.error('fake export failure'); process.exit(1); }
  const sid = process.argv[3];
  if (!fs.existsSync(sessionFile(sid))) { console.error(`unknown session ${sid}`); process.exit(1); }
  const session = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8'));
  if (process.env.FAKE_OC_EXPORT_SID) session.info.id = process.env.FAKE_OC_EXPORT_SID;
  if (process.env.FAKE_OC_EXPORT_DIR) session.info.directory = process.env.FAKE_OC_EXPORT_DIR;
  if (process.env.FAKE_OC_EXPORT_OMIT) delete session.info[process.env.FAKE_OC_EXPORT_OMIT];
  if (process.env.FAKE_OC_EXPORT_COUNT) fs.appendFileSync(process.env.FAKE_OC_EXPORT_COUNT, 'export\n');
  if (process.env.FAKE_OC_EXPORT_PAD) session.info.padding = 'x'.repeat(Number(process.env.FAKE_OC_EXPORT_PAD));
  console.error(`Exporting session: ${sid}`);
  process.stdout.write(JSON.stringify(session) + '\n'); process.exit(0);
}
if (sub !== 'run') { console.error(`fake-opencode: unknown subcommand ${sub}`); process.exit(3); }
const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
const argv = process.argv.slice(2);
if (process.env.FAKE_OC_ARGV_FILE) fs.writeFileSync(process.env.FAKE_OC_ARGV_FILE, JSON.stringify({ argv, cwd: process.cwd(), env: { OGENTCO_MODE: process.env.OGENTCO_MODE, OGENTCO_ROOT: process.env.OGENTCO_ROOT, OGENTCO_POLICY_LOG: process.env.OGENTCO_POLICY_LOG, OGENTCO_TERMINATE_FILE: process.env.OGENTCO_TERMINATE_FILE, OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT } }));
if (process.env.FAKE_OC_NO_GUARD !== '1') {
  for (const url of cfg.plugin || []) {
    try {
      const mod = await import(url);
      const factory = Object.values(mod).find((v) => typeof v === 'function');
      const hooks = await factory({});
      if (hooks.config) await hooks.config(cfg);
    } catch (e) { console.error(`plugin load failed: ${e.message}`); }
  }
}
if (process.env.FAKE_OC_EFFECTIVE_CONFIG) fs.writeFileSync(process.env.FAKE_OC_EFFECTIVE_CONFIG, JSON.stringify(cfg));
// OpenCode's fallback resolves default_agent; a disabled default cannot run.
if (cfg.default_agent && cfg.agent?.[cfg.default_agent]?.disable) { console.error(`No primary default agent: ${cfg.default_agent}`); process.exit(1); }
const behavior = process.env.FAKE_OC_BEHAVIOR || 'replay';
const runId = path.basename(process.env.OGENTCO_RUN_DIR);
const sid = `ses_fake_${runId}`;
const userId = `user_${runId}`;
const requested = argv[argv.indexOf('-m') + 1] || 'local/fake-model';
const slash = requested.indexOf('/');
const provider = process.env.FAKE_OC_PROVIDER || requested.slice(0, slash);
const model = requested.slice(slash + 1);
const parentId = argv.includes('--session') ? argv[argv.indexOf('--session') + 1] : null;
const parent = parentId ? JSON.parse(fs.readFileSync(sessionFile(parentId), 'utf8')) : null;
const session = { info: { id: sid, directory: process.cwd(), model: { providerID: provider, id: model } }, messages: [...(parent?.messages || []), { info: { id: userId, role: 'user', time: { created: Date.now() } }, parts: [] }] };
fs.mkdirSync(store, { recursive: true });
const save = () => fs.writeFileSync(sessionFile(sid), JSON.stringify(session));
function emit(ev) {
  if (ev.sessionID) ev.sessionID = sid;
  if (ev.part?.sessionID) ev.part.sessionID = sid;
  if (ev.part?.messageID) ev.part.messageID += `_${runId}`;
  ev.timestamp = Date.now();
  const mid = ev.part?.messageID;
  if (mid) {
    let m = session.messages.find((m) => m.info.id === mid);
    if (!m) { m = { info: { id: mid, parentID: userId, role: 'assistant', providerID: provider, modelID: model, time: { created: Date.now() } }, parts: [] }; session.messages.push(m); }
    m.parts.push(ev.part);
    if (ev.type === 'step_finish') { m.info.finish = ev.part.reason; m.info.time.completed = Date.now(); }
  }
  save();
  process.stdout.write(JSON.stringify(ev) + '\n');
}
if (behavior === 'replay' || behavior === 'truncated') {
  const lines = fs.readFileSync(process.env.FAKE_OC_TRACE, 'utf8').split('\n').filter((l) => l.trim());
  for (let i = 0; i < lines.length; i++) {
    if (behavior === 'truncated' && i === lines.length - 1) { process.stdout.write(lines[i].slice(0, Math.floor(lines[i].length / 2))); break; }
    emit(JSON.parse(lines[i]));
    await new Promise((r) => setTimeout(r, 5));
  }
  process.stdout.write('', () => process.exit(parseInt(process.env.FAKE_OC_EXIT || '0', 10)));
} else if (behavior === 'hang' || behavior === 'hang-stubborn' || behavior === 'terminate') {
  emit({ type: 'step_start', sessionID: sid, part: { id: 'prt_fake', messageID: 'msg_fake', type: 'step-start' } });
  if (behavior === 'terminate') setTimeout(() => fs.writeFileSync(process.env.OGENTCO_TERMINATE_FILE, JSON.stringify({ reason: 'fake: the same refused write call was repeated 5 times' })), 500);
  else {
    const child = behavior === 'hang' ? spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }) : spawn('bash', ['-c', 'trap "" TERM; sleep 300'], { detached: true, stdio: 'ignore' });
    child.unref();
    if (process.env.FAKE_OC_CHILD_PID_FILE) fs.writeFileSync(process.env.FAKE_OC_CHILD_PID_FILE, String(child.pid));
  }
  setInterval(() => {}, 1000);
} else { console.error(`fake-opencode: unknown behavior ${behavior}`); process.exit(3); }
