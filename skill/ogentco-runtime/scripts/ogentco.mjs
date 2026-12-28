#!/usr/bin/env node
/**
 * ogentco.mjs — run the OpenCode coding agent headless, under a permission mode, as a subagent.
 *
 *   node ogentco.mjs run     --mode M --cwd DIR (--task TEXT | --task-file F) [--timeout S] [--wait S]
 *                            [--detach] [--cloud] [--model ID] [--name N] [--json]
 *   node ogentco.mjs resume  <run-id> (--task TEXT | --task-file F) [same flags]
 *   node ogentco.mjs result  <run-id> [--wait S] [--json]
 *   node ogentco.mjs status  [--cloud] [--json]
 *   node ogentco.mjs list    [-n N]
 *   node ogentco.mjs plan    (flags of run; prints the resolved command as JSON, runs nothing)
 *   node ogentco.mjs parse   <trace.jsonl> [--policy-log F] [--session F] [--expect-provider P] [--exit-code N] [--signal SIG] [--started-ms MS]
 *   node ogentco.mjs supervise <run-dir>   (internal: the detached supervisor)
 *
 * Every run lives in its own directory under ~/.cache/ogentco/runs (OGENTCO_RUNS_DIR):
 * task.md, contract.md, meta.json, trace.jsonl, stderr.log, policy.jsonl, session.json,
 * heartbeat, result.json, report.md and, written last, exit. The presence of `exit` is the
 * completion signal. `run` starts a detached supervisor that owns OpenCode, the timeout and
 * the report, then waits on `exit` for at most --wait seconds, so the run survives the caller.
 * Environment: OGENTCO_LAUNCHER overrides the opencode launcher (tests), OGENTCO_RUNS_DIR the
 * run directory, OGENTCO_SKIP_PROBE=1 skips the network probe in `status`, OGENTCO_PROVIDER /
 * OGENTCO_CLOUD_PROVIDER / OGENTCO_CLOUD_MODEL name the providers in OpenCode's config.
 * OGENTCO_PROVIDER is the default only: --model <provider>/<id> selects any other local provider
 * in that config; the cloud provider still needs --cloud. `status` lists the selectable providers.
 * Defaults: local / openrouter / anthropic/claude-opus-5. OGENTCO_POLICY_FILE names the policy
 * file and OGENTCO_KEEP_ENV the credential-like variables a local run may see; OGENTCO_GUARD_GRACE is
 * the time in seconds OpenCode gets to load the guard, and OGENTCO_EXPORT_TIMEOUT the time in seconds
 * one attempt to export the finished session may take (see the README).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MODES, TOOLS_BY_MODE, ALL_TOOLS, NEVER_TOOLS, PERMISSION_KEYS, POLICY as NAMES, POLICY_FILE, protectedCategory, protectedSummary, canonicalize } from './ogentco-policy.mjs';
import { gistOf } from './ogentco-guard-impl.mjs';

const SELF = fileURLToPath(import.meta.url);
const SKILL_DIR = path.resolve(path.dirname(SELF), '..');
const GUARD = process.env.OGENTCO_GUARD_PLUGIN || path.join(SKILL_DIR, 'plugin', 'ogentco-guard.js');
const GUARD_GRACE_S = Math.max(5, Number(process.env.OGENTCO_GUARD_GRACE) || 45);   // seconds OpenCode gets to load the guard plugin before the run is stopped as untrusted
const EXPORT_TIMEOUT_S = Math.max(1, Number(process.env.OGENTCO_EXPORT_TIMEOUT) || 45);   // seconds one attempt to export the finished session may take
const POLICY = path.join(SKILL_DIR, 'scripts', 'ogentco-policy.mjs');
const RUNS_DIR = process.env.OGENTCO_RUNS_DIR || path.join(os.homedir(), '.cache', 'ogentco', 'runs');
const OC_CFG_DIR = process.env.OGENTCO_OPENCODE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode');
// Provider names as they appear in OpenCode's config: one for the local model server, one for explicit cloud runs.
const LOCAL_PROVIDER = process.env.OGENTCO_PROVIDER || 'local';
const CLOUD_PROVIDER = process.env.OGENTCO_CLOUD_PROVIDER || 'openrouter';
const AGENT_NAME = 'ogentco';
const DEFAULTS = { mode: 'investigate', timeout: 3600, wait: 540, terminateAfter: 5, steps: 500, cloudModel: process.env.OGENTCO_CLOUD_MODEL || 'anthropic/claude-opus-5' };
const BOOLEAN_FLAGS = new Set(['detach', 'cloud', 'json', 'help', 'h']);

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') || /^-[a-zA-Z]$/.test(a)) {
      const k = a.replace(/^--?/, '');
      if (BOOLEAN_FLAGS.has(k)) { out[k] = true; continue; }
      const v = argv[i + 1];
      if (v === undefined) { out[k] = true; continue; }
      if (k === 'attach') { (out.attach ||= []).push(v); i++; continue; }   // repeatable
      out[k] = v; i++;
    } else out._.push(a);
  }
  return out;
}

function fail(msg, code = 2) { process.stderr.write(`ogentco: ${msg}\n`); process.exit(code); }
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function writeAtomic(file, text) { const tmp = `${file}.tmp-${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); }
function touch(file) { try { const t = new Date(); fs.utimesSync(file, t, t); } catch { try { fs.writeFileSync(file, ''); } catch { /* ignore */ } } }
function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function nowIso() { return new Date().toISOString(); }
function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32); }
function newRunId(name) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const s = slug(name);
  return `${ts}-${crypto.randomBytes(3).toString('hex')}${s ? `-${s}` : ''}`;
}
/** The first executable called `name` on PATH, or null. */
function onPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return null;
}
/** OGENTCO_LAUNCHER, then a launcher of one's own in ~/.local/bin, then the program on PATH. A cloud run prefers `opencode-cloud`. */
function launcherFor(cloud) {
  if (process.env.OGENTCO_LAUNCHER) return process.env.OGENTCO_LAUNCHER;
  const own = (name) => { const f = path.join(os.homedir(), '.local', 'bin', name); return fs.existsSync(f) ? f : onPath(name); };
  return (cloud && own('opencode-cloud')) || own('opencode') || path.join(os.homedir(), '.local', 'bin', 'opencode');
}
// Names of environment variables that usually hold a credential.
const CREDENTIAL_ENV = /(^|_)(API_?KEY|ACCESS_?KEY(_ID)?|SECRET(_KEY)?|TOKEN|PASSWORD|PASSWD|CREDENTIALS)$/i;
/**
 * The environment handed to the agent. A run on the local model needs no cloud credential, so variables that look
 * like one are withheld; OGENTCO_KEEP_ENV (names separated by commas) lists exceptions, for example the variable that
 * holds the key of a local endpoint. A cloud run keeps the caller's environment.
 */
export function agentEnv(base, cloud) {
  if (cloud) return { ...base };
  const keep = new Set(String(base.OGENTCO_KEEP_ENV || '').split(',').map((n) => n.trim()).filter(Boolean));
  return Object.fromEntries(Object.entries(base).filter(([name]) => keep.has(name) || !CREDENTIAL_ENV.test(name)));
}

/** Strip line and block comments outside strings, then parse. OpenCode's config is JSONC. */
export function parseJsonc(text) {
  let out = ''; let i = 0; let q = null;
  const s = String(text);
  while (i < s.length) {
    const c = s[i];
    if (q) { out += c; if (c === '\\') { out += s[i + 1] ?? ''; i += 2; continue; } if (c === q) q = null; i++; continue; }
    if (c === '"') { q = c; out += c; i++; continue; }
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') { i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++; if (i >= s.length) throw new SyntaxError('unterminated JSONC block comment'); out += ' '; i += 2; continue; }
    out += c; i++;
  }
  // trailing commas, outside strings
  let clean = ''; q = null;
  for (let j = 0; j < out.length; j++) {
    const c = out[j];
    if (q) { clean += c; if (c === '\\') { clean += out[j + 1] ?? ''; j++; continue; } if (c === q) q = null; continue; }
    if (c === '"') { q = c; clean += c; continue; }
    if (c === ',') { let k = j + 1; while (k < out.length && /\s/.test(out[k])) k++; if (out[k] === '}' || out[k] === ']') continue; }
    clean += c;
  }
  return JSON.parse(clean);
}
export function ocConfigPaths() { return [path.join(OC_CFG_DIR, 'opencode.json'), path.join(OC_CFG_DIR, 'opencode.jsonc')]; }
/** OpenCode's global config (opencode.json with opencode.jsonc merged over it, as OpenCode does). */
function mergeConfig(a, b) {
  const out = { ...a };
  for (const [key, value] of Object.entries(b)) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key]) ? mergeConfig(out[key], value) : value;
  }
  return out;
}
export function ocConfig() {
  let cfg = {};
  for (const f of ocConfigPaths()) {
    if (!fs.existsSync(f)) continue;
    try { cfg = mergeConfig(cfg, parseJsonc(fs.readFileSync(f, 'utf8'))); } catch { /* a broken file is reported by status */ }
  }
  return cfg;
}
/** The configured default model for a provider: the config's `model` when it names that provider, else the provider's first model. */
export function defaultModelFor(cfg, provider) {
  const m = typeof cfg.model === 'string' ? cfg.model : '';
  if (m.startsWith(`${provider}/`)) return m.slice(provider.length + 1);
  const models = cfg.provider && cfg.provider[provider] && cfg.provider[provider].models;
  const ids = models && typeof models === 'object' ? Object.keys(models) : [];
  return ids[0] || null;
}
/** Local providers from OpenCode's trusted global config: id → { base_url, models }.
 *  Local means a plain-http endpoint (a server on this machine or network): every cloud API is https, so a hand-added https
 *  provider with a literal key is never selectable without --cloud, and the cloud provider is never local whatever
 *  the config says. */
export function localProviders(cfg) {
  const out = {};
  for (const [id, p] of Object.entries(cfg.provider || {})) {
    if (id === CLOUD_PROVIDER || !p || typeof p !== 'object') continue;
    const url = typeof p.options?.baseURL === 'string' ? p.options.baseURL : '';
    if (!/^http:\/\//i.test(url)) continue;
    out[id] = { base_url: url, models: p.models && typeof p.models === 'object' ? Object.keys(p.models) : [] };
  }
  return out;
}
function findRunDir(id) {
  if (!id) fail('a run id is required');
  const direct = path.join(RUNS_DIR, id);
  if (fs.existsSync(path.join(direct, 'meta.json'))) return direct;
  if (fs.existsSync(id) && fs.existsSync(path.join(id, 'meta.json'))) return path.resolve(id);
  let dirs = [];
  try { dirs = fs.readdirSync(RUNS_DIR).filter((d) => d.includes(id)); } catch { /* none */ }
  if (dirs.length === 1) return path.join(RUNS_DIR, dirs[0]);
  if (dirs.length > 1) fail(`run id '${id}' is ambiguous: ${dirs.join(', ')}`);
  fail(`no run matches '${id}' under ${RUNS_DIR}`);
}

// ---------------------------------------------------------------------------
// contract, inline config and command line
// ---------------------------------------------------------------------------

export function contractText(mode, root, tools) {
  const modeLine = {
    read: 'This is a read-only mode. Do not change any file or repository state. If the task requires a change, describe the change you would make instead of making it.',
    investigate: 'This is a read-only mode with a shell for inspection and test runs. Do not change any file or repository state. If the task requires a change, describe the change you would make instead of making it.',
    implement: `Create and modify files only under the workspace root, and run shell commands only with a working directory under it. Do not push to remotes, do not delete recursively outside the root, and do not touch protected files (${protectedSummary()}).`,
    full: `Full tool access. Protected files (${protectedSummary()}) remain off limits.`,
  }[mode];
  return [
    'oGentCo contract',
    '',
    'You are running as oGentCo, a headless OpenCode subagent launched by Claude Code. Nobody is watching this run and nobody can answer a question, so never ask one; make a reasonable assumption and state it in your final report.',
    `Permission mode: ${mode}. Workspace root: ${root}. Tools available: ${tools.join(', ')}.`,
    modeLine,
    'A tool call the policy refuses returns an error that begins "oGentCo policy". The refusal forbids the action itself, not merely the tool that attempted it: do not try to achieve the same effect through another tool, through the shell, or through a script. Read the reason, adapt the approach, and if the task cannot be completed within this mode, say so in the report.',
    'Finish with a plain-language report in four short parts: what you did; which files you changed (full paths) or "no files changed"; what you verified and how; what remains open.',
    '',
  ].join('\n');
}

/**
 * The inline OpenCode config (OPENCODE_CONFIG_CONTENT) for a run. It is merged last, over the
 * global and any project config, so every key a project could turn against the run is pinned
 * here: the provider definition (copied from the trusted global config, so a project cannot
 * repoint its base URL), the model and the auxiliary model, sharing, snapshots, formatters, the
 * language servers, the shell the policy parses, and the run agent's own fields.
 */
export function inlineConfig(mode, runDir, { cloud = false, provider = LOCAL_PROVIDER, model = null, trusted = null } = {}) {
  const globalCfg = trusted || ocConfig();
  const cfg = {
    plugin: [pathToFileURL(GUARD).href],
    instructions: [path.join(runDir, 'contract.md')],
    default_agent: AGENT_NAME,
    agent: {
      [AGENT_NAME]: {
        description: `oGentCo run in ${mode} mode`,
        mode: 'primary',
        disable: true, // the guard config hook enables it; a missing guard cannot fall back to another agent
        steps: DEFAULTS.steps,
        permission: Object.fromEntries(['*', ...PERMISSION_KEYS, 'todowrite'].map((k) => [k, 'deny'])),
      },
    },
    permission: { '*': 'deny' },
    tools: Object.fromEntries([...ALL_TOOLS, ...NEVER_TOOLS].map((t) => [t, false])),
    share: 'disabled',
    snapshot: false,
    formatter: false,
    lsp: false,
    shell: '/bin/bash',
    enabled_providers: cloud ? [LOCAL_PROVIDER, provider] : [provider],   // a local run sees its own provider alone
  };
  const frozen = {};
  for (const name of cloud ? [LOCAL_PROVIDER, provider] : [provider]) {
    if (globalCfg.provider && globalCfg.provider[name]) frozen[name] = globalCfg.provider[name];
  }
  if (Object.keys(frozen).length) cfg.provider = frozen;
  if (model) {
    cfg.model = `${provider}/${model}`;
    cfg.small_model = `${provider}/${model}`;
    cfg.agent[AGENT_NAME].model = `${provider}/${model}`;
  }
  return cfg;
}

/** Resolve everything a run needs without touching the filesystem (except reads). Throws on bad input. */
export function buildRun(opts, { forResume = null } = {}) {
  if (NAMES.error) throw new Error(NAMES.error);
  const mode = opts.mode || forResume?.mode || DEFAULTS.mode;
  if (!MODES.includes(mode)) throw new Error(`unknown mode '${mode}'; use one of ${MODES.join(', ')}`);
  const root = path.resolve(opts.cwd || forResume?.root || process.cwd());
  let st = null;
  try { st = fs.statSync(root); } catch { /* handled below */ }
  if (!st || !st.isDirectory()) throw new Error(`--cwd ${root} does not exist or is not a directory`);
  let task = null;
  if (opts['task-file']) {
    try { task = fs.readFileSync(opts['task-file'], 'utf8'); } catch (e) { throw new Error(`cannot read --task-file: ${e.message}`); }
  } else if (typeof opts.task === 'string') task = opts.task;
  if (!task || !task.trim()) throw new Error('a task is required: --task TEXT or --task-file FILE');
  const cloud = Boolean(opts.cloud || forResume?.cloud);
  let provider = cloud ? CLOUD_PROVIDER : LOCAL_PROVIDER;
  const launcher = launcherFor(cloud);
  const cfg = ocConfig();
  const local = localProviders(cfg);
  let model = opts.model || forResume?.model_requested || null;
  if (model && !model.includes('/') && Object.hasOwn(local, model)) throw new Error(`--model ${model} names a provider, not a model: write <provider>/<served id> (see 'status')`);
  if (model && model.includes('/') && !Object.hasOwn(cfg.provider?.[provider]?.models || {}, model)) {
    // a leading segment is a provider prefix only when it names a provider; native ids such as
    // example-org/example-model carry a slash of their own
    const prefix = model.split('/')[0];
    const known = new Set([LOCAL_PROVIDER, CLOUD_PROVIDER, ...Object.keys(cfg.provider || {})]);
    if (prefix === provider) model = model.slice(prefix.length + 1);
    else if (!cloud && Object.hasOwn(local, prefix)) { provider = prefix; model = model.slice(prefix.length + 1); }   // another local provider, chosen for this run
    else if (known.has(prefix)) throw new Error(`--model ${model} names provider '${prefix}' but this run uses '${provider}'${cloud ? '' : ` (add --cloud for ${CLOUD_PROVIDER}, and only when the user asked for it)`}`);
    if (!model) throw new Error(`--model ${opts.model || forResume?.model_requested}: no model id after the provider`);
  }
  if (!model) model = cloud ? DEFAULTS.cloudModel : defaultModelFor(cfg, LOCAL_PROVIDER);
  if (!model) throw new Error(`no model: OpenCode's config names no '${LOCAL_PROVIDER}' model and --model was not given (set "model" in ${path.join(OC_CFG_DIR, 'opencode.jsonc')})`);
  // Files handed to the run (--attach, repeatable; a relative path counts from the directory the runner was started in): attached to the first message by OpenCode itself, images as images when
  // the model is vision-capable. Any regular file may be attached, wherever it lives, except the protected and
  // credential categories, which never reach a run. The policy's categories are the judge, as for every tool call.
  const attachments = [];
  for (const raw of [].concat(opts.attach || forResume?.attach || [])) {
    const abs = path.resolve(String(raw));
    let ast = null; try { ast = fs.statSync(abs); } catch { /* below */ }
    if (!ast || !ast.isFile()) throw new Error(`--attach ${raw}: not a file`);
    // The name given and the file it really is are both judged: a symlink is no disguise.
    const category = protectedCategory(abs) || protectedCategory(canonicalize(abs));
    if (category) throw new Error(`--attach ${raw}: ${category} files are never handed to a run`);
    attachments.push(abs);
  }
  const tools = TOOLS_BY_MODE[mode];
  const timeout = Math.max(10, parseInt(opts.timeout ?? DEFAULTS.timeout, 10) || DEFAULTS.timeout);
  const wait = Math.max(0, parseInt(opts.wait ?? DEFAULTS.wait, 10) || (opts.wait === '0' ? 0 : DEFAULTS.wait));
  const terminateAfter = Math.max(2, parseInt(opts['terminate-after'] ?? DEFAULTS.terminateAfter, 10) || DEFAULTS.terminateAfter);
  const warnings = [];
  if (cloud) warnings.push(`cloud mode: this run uses ${CLOUD_PROVIDER} through the cloud launcher, not the local model. Use only when the user asked for it.`);
  const configuredProvider = typeof cfg.model === 'string' && cfg.model.includes('/') ? cfg.model.split('/')[0] : null;
  if (!cloud && configuredProvider && configuredProvider !== LOCAL_PROVIDER) warnings.push(`OpenCode's default model is '${cfg.model}', not on '${LOCAL_PROVIDER}'; the run pins the model to ${LOCAL_PROVIDER} anyway.`);
  if (!cloud && provider !== LOCAL_PROVIDER) warnings.push(`provider '${provider}' (${local[provider].base_url || '?'}) selected with --model; the default is '${LOCAL_PROVIDER}'.`);
  if (!cloud && local[provider] && !local[provider].models.includes(model)) warnings.push(`model '${model}' is not listed on '${provider}' (listed: ${local[provider].models.join(', ') || 'none'}); the run may fail at launch if the server does not offer it.`);
  const argsFor = (runDir, runId = '<run-id>', sessionId = null) => {
    const a = ['run', '--format', 'json', '--agent', AGENT_NAME, '-m', `${provider}/${model}`, '--title', runId];
    if (sessionId) a.push('--session', sessionId, '--fork');
    for (const f of attachments) a.push(`--file=${f}`);
    a.push(`--file=${path.join(runDir, 'task.md')}`, '--', attachments.length ? 'Carry out the task in the attached task.md; the other attached files are its inputs.' : 'Carry out the task in the attached task.md.');
    return a;
  };
  const configFor = (runDir) => inlineConfig(mode, runDir, { cloud, provider, model, trusted: cfg });
  const envFor = (runDir) => ({
    OPENCODE_CONFIG_CONTENT: JSON.stringify(configFor(runDir)),
    OGENTCO_MODE: mode,
    OGENTCO_ROOT: root,
    OGENTCO_RUN_DIR: runDir,
    OGENTCO_POLICY_LOG: path.join(runDir, 'policy.jsonl'),
    OGENTCO_TERMINATE_FILE: path.join(runDir, 'terminate'),
    OGENTCO_TERMINATE_AFTER: String(terminateAfter),
    ...(process.env.OGENTCO_POLICY_FILE ? { OGENTCO_POLICY_FILE: POLICY_FILE } : {}),   // absolute: the agent starts in another directory
  });
  return { mode, root, task, cloud, provider, launcher, model, tools, attachments, timeout, wait, terminateAfter, warnings, argsFor, envFor, configFor, contract: contractText(mode, root, tools), name: opts.name || null };
}

// ---------------------------------------------------------------------------
// trace parsing and status
// ---------------------------------------------------------------------------

export function parseJsonl(text) {
  const events = [];
  let dropped = 0;
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (t[0] !== '{') { dropped++; continue; }
    try { events.push(JSON.parse(t)); } catch { dropped++; }
  }
  return { events, dropped };
}

function currentAssistants(session, traceText, isolate) {
  const assistants = Array.isArray(session?.messages) ? session.messages.filter((m) => m?.info?.role === 'assistant') : [];
  if (!isolate) return assistants;
  const ids = new Set(parseJsonl(traceText).events.map((e) => e.part?.messageID).filter(Boolean));
  const parents = new Set(assistants.filter((m) => ids.has(m.info.id)).map((m) => m.info.parentID).filter(Boolean));
  return assistants.filter((m) => ids.has(m.info.id) || (m.info.parentID && parents.has(m.info.parentID)));
}

const REJECTED = /rejected permission|user rejected/i;
const RULE_DENIED = /specified a rule which prevents/i;

/**
 * Turn an OpenCode JSON trace, the policy log and the session export into the result object.
 * `hint` is the supervisor's view: { status_hint, exit_code, signal, error, expect_provider }.
 */
export function parseTrace(traceText, policyText = '', hint = {}, session = null) {
  const { events, dropped } = parseJsonl(traceText);
  const policy = parseJsonl(policyText).events;
  const blocked = policy.filter((p) => p.allow === false);
  let steps = 0; let stepsFinished = 0;
  const calls = [];
  const byId = new Map();
  const texts = new Map(); // messageID -> [text]
  let lastTextMessage = null;
  const errors = [];
  let sessionId = null;
  let lastReason = null;
  const usage = { input: 0, output: 0, reasoning: 0, total: 0 };
  let idx = 0;
  for (const ev of events) {
    idx++;
    if (ev.sessionID && !sessionId) sessionId = ev.sessionID;
    const part = ev.part || {};
    switch (ev.type) {
      case 'step_start': steps++; break;
      case 'step_finish': {
        stepsFinished++;
        lastReason = part.reason || null;
        const tk = part.tokens || {};
        usage.input += tk.input || 0; usage.output += tk.output || 0; usage.reasoning += tk.reasoning || 0;
        usage.total += tk.total || ((tk.input || 0) + (tk.output || 0));
        break;
      }
      case 'tool_use': {
        const id = part.callID || part.id || `#${idx}`;
        const st = part.state || {};
        let rec = byId.get(id);
        if (!rec) { rec = { id, tool: part.tool, gist: '', is_error: null, blocked: false, order: idx, duration_ms: null }; byId.set(id, rec); calls.push(rec); }
        if (st.input) rec.gist = gistOf(part.tool, st.input);
        if (st.status === 'completed') {
          rec.is_error = false;
          rec.result_head = String(st.output ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
          const meta = st.metadata || {};
          if (typeof meta.exit === 'number') { rec.exit_code = meta.exit; rec.failed = meta.exit !== 0; }
          if (meta.timeout || meta.aborted) rec.failed = true;
        } else if (st.status === 'error') {
          rec.is_error = true;
          const err = String(st.error ?? '');
          rec.result_head = err.replace(/\s+/g, ' ').trim().slice(0, 200);
          rec.blocked = /oGentCo policy/.test(err);
          rec.rejected = REJECTED.test(err);
          rec.denied_by_rule = RULE_DENIED.test(err);
        } else rec.is_error = null; // pending or running
        if (st.time && st.time.start && st.time.end) rec.duration_ms = st.time.end - st.time.start;
        break;
      }
      case 'text': {
        const mid = part.messageID || 'last';
        if (!texts.has(mid)) texts.set(mid, []);
        texts.get(mid).push(part.text || '');
        lastTextMessage = mid;
        break;
      }
      case 'error': {
        const e = ev.error || {};
        errors.push((e.data && e.data.message) || e.message || e.name || 'unknown error');
        break;
      }
      default: break;
    }
  }
  const finalText = lastTextMessage ? texts.get(lastTextMessage).join('').trim() : '';
  const incomplete = calls.filter((c) => c.is_error === null).length;
  const rejected = calls.find((c) => c.rejected) || null;
  const counts = {};
  for (const c of calls) counts[c.tool] = (counts[c.tool] || 0) + 1;

  // provider and model come from the session export; the event stream does not carry them.
  // On a resumed run the export also holds the parent's history, so only messages
  // belonging to the current request (identified by trace message IDs/parentID) are audited.
  let model = null; let provider = null;
  const providers = new Set();
  const exportProblems = [];
  const assistants = currentAssistants(session, traceText, typeof hint.started_ms === 'number');
  if (session && typeof session === 'object') {
    for (const m of assistants) {
      const info = m.info || m;
      if (info.role !== 'assistant') continue;
      if (info.providerID) { provider = info.providerID; providers.add(info.providerID); }
      if (info.modelID) model = info.modelID;
      if (!info.providerID || !info.modelID) exportProblems.push(`assistant message ${info.id || '?'} has no provider/model evidence`);
      if (info.error) exportProblems.push(`assistant message ${info.id || '?'} recorded an error: ${JSON.stringify(info.error).slice(0, 160)}`);
      for (const part of m.parts || []) {
        if (part && part.type === 'tool' && part.state && (part.state.status === 'pending' || part.state.status === 'running')) exportProblems.push(`tool call ${part.callID || part.id || '?'} (${part.tool}) is still ${part.state.status} in the session export`);
      }
      if (!info.finish && !info.error) exportProblems.push(`assistant message ${info.id || '?'} is unfinished in the session export`);
    }
  }
  if (hint.expect_provider && !assistants.length) exportProblems.push('no current assistant provider/model evidence; the provider could not be verified');

  let status; let statusReason = '';
  const h = hint.status_hint || null;
  if (h === 'runner_error') { status = 'runner_error'; statusReason = hint.error || 'the runner could not start opencode'; }
  else if (hint.expect_provider && [...providers].some((p) => p !== hint.expect_provider)) { status = 'runner_error'; statusReason = `provider mismatch: the session shows ${[...providers].join(', ')}, expected ${hint.expect_provider}`; }
  else if (h === 'timeout') { status = 'timeout'; statusReason = `opencode exceeded the run timeout`; }
  else if (h === 'terminated') { status = 'terminated'; statusReason = hint.error || 'stopped by the loop guard'; }
  else if (h === 'abandoned') { status = 'abandoned'; statusReason = hint.error || 'the supervisor died before finishing'; }
  else if (errors.length) { status = 'error'; statusReason = errors[0]; }
  else if (hint.export_error) { status = 'error'; statusReason = `session export failed (${hint.export_error}); the provider could not be verified`; }
  else if (exportProblems.length) { status = 'error'; statusReason = exportProblems[0]; }
  else if (!steps) { status = 'error'; statusReason = 'no assistant step in the trace'; }
  else if (rejected) { status = 'error'; statusReason = `OpenCode auto-rejected a permission request (${rejected.tool}: ${rejected.gist}); the run's permission config let an ask through and the run was cut short`; }
  else if (incomplete) { status = 'error'; statusReason = `${incomplete} tool call(s) started but never finished`; }
  else if (steps > stepsFinished) { status = 'error'; statusReason = 'the assistant response was interrupted before it finished'; }
  else if (lastReason === 'length') { status = 'error'; statusReason = 'the model hit the output limit before it finished (step reason length); any final text is incomplete'; }
  else if (lastReason !== 'stop') { status = 'error'; statusReason = `the run ended while the model still wanted tool calls (last step reason '${lastReason}')`; }
  else if (hint.signal) { status = 'error'; statusReason = `opencode was killed by ${hint.signal}`; }
  else if (hint.exit_code !== undefined && hint.exit_code !== null && hint.exit_code !== 0) { status = 'error'; statusReason = `opencode exited with code ${hint.exit_code}`; }
  else { status = 'ok'; }

  return {
    status, status_reason: statusReason, session_id: sessionId, model, provider, turns: steps,
    tool_calls: calls.map(({ order, rejected: _r, ...c }) => c), tool_counts: counts,
    blocked: blocked.map((b) => ({ tool: b.tool, gist: b.gist, category: b.category, repeat: b.repeat || 1 })),
    native_denials: calls.filter((c) => c.denied_by_rule).map((c) => ({ id: c.id, tool: c.tool, gist: c.gist })),
    failed_calls: calls.filter((c) => c.failed).length,
    export_error: hint.export_error || null, export_problems: exportProblems,
    usage, final_text: finalText, stop_reason: lastReason, incomplete_tool_calls: incomplete, interrupted_assistant: steps > stepsFinished,
    errors, dropped_lines: dropped, events: events.length,
    exit_code: hint.exit_code ?? null, signal: hint.signal ?? null,
  };
}

export function renderReport(r) {
  const L = [];
  L.push(`# oGentCo run ${r.run_id} — status: ${r.status}${r.status_reason ? ` (${r.status_reason})` : ''}`);
  L.push(`mode: ${r.mode} · root: ${r.root} · model: ${r.provider || '?'}/${r.model || r.model_requested || '?'} · ${r.duration_s ?? '?'} s · ${r.turns} step(s) · tokens in/out/reasoning ${r.usage.input}/${r.usage.output}/${r.usage.reasoning}`);
  if (r.parent) L.push(`resumed from: ${r.parent}`);
  if (r.session_id) L.push(`opencode session: ${r.session_id}`);
  if (r.warnings && r.warnings.length) for (const w of r.warnings) L.push(`warning: ${w}`);
  if (r.attachments && r.attachments.length) L.push(`attachments: ${r.attachments.join(', ')}`);
  L.push('');
  L.push('## Final message');
  L.push(r.final_text ? r.final_text : '(no final message)');
  L.push('');
  L.push(`## Tool calls (${r.tool_calls.length})`);
  r.tool_calls.forEach((c, i) => {
    const flag = c.blocked ? 'blocked' : c.is_error === null ? 'unfinished' : c.is_error ? (c.denied_by_rule ? 'denied by an OpenCode rule' : 'error') : c.failed ? `ok, exit ${c.exit_code ?? '?'}` : 'ok';
    L.push(`${i + 1}. ${c.tool} — ${c.gist || '(no arguments)'} [${flag}]`);
  });
  L.push('');
  L.push(`## Blocked calls (${r.blocked.length})`);
  for (const b of r.blocked) L.push(`- ${b.tool}: ${b.gist} (${b.category}${b.repeat > 1 ? `, repeated ${b.repeat}×` : ''})`);
  if (r.stderr_tail) { L.push(''); L.push('## stderr (tail)'); L.push('```'); L.push(r.stderr_tail); L.push('```'); }
  L.push('');
  L.push(`## Run directory`);
  L.push(r.run_dir);
  L.push(`result: ${path.join(r.run_dir, 'result.json')} · trace: ${path.join(r.run_dir, 'trace.jsonl')} · fetch again: node ${SELF} result ${r.run_id}`);
  L.push('');
  return L.join('\n');
}

/**
 * Only one process may finalize a run; the lock file is created atomically and names its owner
 * (pid and process start time). An inherited flock descriptor holds ownership until
 * publication or process death, so reclaiming an abandoned run cannot race.
 */
const finalizerLocks = new Map();
export function claimFinalize(runDir) {
  if (finalizerLocks.has(runDir)) return false;
  const lock = path.join(runDir, 'finalizing');
  const fd = fs.openSync(lock, 'a+');
  // flock on an inherited fd locks the shared open-file description. Keeping the
  // parent fd open retains ownership; process death releases it automatically.
  const r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (r.status !== 0) {
    fs.closeSync(fd);
    if (r.error || r.status !== 1) throw new Error(`cannot acquire finalizer lock: ${r.error?.message || r.stderr}`);
    return false;
  }
  if (fs.existsSync(path.join(runDir, 'exit'))) { fs.closeSync(fd); return false; }
  fs.ftruncateSync(fd, 0);
  fs.writeSync(fd, `${process.pid} ${procStart(process.pid) || ''}\n`);
  finalizerLocks.set(runDir, fd);
  return true;
}
function releaseFinalize(runDir) {
  const fd = finalizerLocks.get(runDir);
  if (fd !== undefined) { fs.closeSync(fd); finalizerLocks.delete(runDir); }
}

/** The session id a trace recorded, if any. */
function sessionIdFromTrace(traceText) {
  for (const ev of parseJsonl(traceText).events) if (ev.sessionID) return ev.sessionID;
  return null;
}

function samePath(a, b) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

/**
 * `opencode export <session>` into <run>/session.json; the event stream carries no provider or
 * model, so a run is verified only through a validated export: it must be JSON, name the same
 * session, and belong to the run's root. One retry; stdin ignored; SIGKILL at the deadline;
 * stderr kept in export.log. Returns { session, error }.
 */
export function validateExport(j, sessionId, root, traceText = null) {
  if (!j?.info || !Array.isArray(j.messages)) return 'export has no info or messages';
  if (!sessionId || j.info.id !== sessionId) return `export names session ${j.info.id || '(missing)'}, expected ${sessionId}`;
  if (typeof j.info.directory !== 'string' || !j.info.directory || !samePath(j.info.directory, root)) return `export belongs to directory ${j.info.directory || '(missing)'}, expected ${root}`;
  const assistants = currentAssistants(j, traceText || '', traceText !== null);
  if (!assistants.length) return 'export has no current assistant messages';
  if (assistants.some((m) => typeof m.info.providerID !== 'string' || !m.info.providerID || typeof m.info.modelID !== 'string' || !m.info.modelID)) return 'export lacks current assistant provider/model evidence';
  if (assistants.some((m) => !m.info.finish && !m.info.error)) return 'export has an unfinished assistant message';
  return null;
}

async function runExport(launcher, sessionId, runDir, root, env, stdoutFd) {
  return await new Promise((resolve) => {
    const child = spawn(launcher, ['export', sessionId], { cwd: root, stdio: ['ignore', stdoutFd, 'pipe'], env, detached: true });
    let stderr = '', error = null, timedOut = false;
    let snapshot = [];
    const identity = { pid: child.pid, start: child.pid ? procStart(child.pid) : null };
    const checkSize = () => { if (fs.fstatSync(stdoutFd).size > 256 * 1024 * 1024) { error = new Error('export output exceeded 256 MiB'); signalSnapshot([identity, ...snapshot], 'SIGKILL'); } };
    const save = () => {
      snapshot = [...snapshot, ...(child.pid && identity.start && procStart(child.pid) === identity.start ? descendantsOf(child.pid) : [])];
      const procs = readJson(path.join(runDir, 'procs.json'), {}) || {};
      writeAtomic(path.join(runDir, 'procs.json'), JSON.stringify({ ...procs, exporter: { ...identity, descendants: snapshot } }) + '\n');
      touch(path.join(runDir, 'heartbeat'));
      checkSize();
    };
    save();
    const heartbeat = setInterval(save, 1000);
    const timer = setTimeout(() => { timedOut = true; signalSnapshot([identity, ...snapshot, ...(identity.start && procStart(child.pid) === identity.start ? descendantsOf(child.pid) : [])], 'SIGKILL'); }, EXPORT_TIMEOUT_S * 1000);
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-1024 * 1024); });
    child.on('error', (e) => { error = e; });
    child.on('close', (status, signal) => {
      clearInterval(heartbeat); clearTimeout(timer);
      checkSize();
      signalSnapshot(snapshot, 'SIGKILL');
      resolve({ status, signal, stderr, error: timedOut ? new Error(`no result within ${EXPORT_TIMEOUT_S} s; OGENTCO_EXPORT_TIMEOUT sets this limit`) : error });
    });
  });
}

export async function exportSession(launcher, sessionId, runDir, root, traceText = null) {
  const out = path.join(runDir, 'session.json');
  const tmp = `${out}.tmp-${process.pid}`;
  if (!sessionId) return { session: null, error: 'the trace recorded no session id' };
  const cached = readJson(out, null);
  if (cached && !validateExport(cached, sessionId, root, traceText)) return { session: cached, error: null };
  if (!launcher || !fs.existsSync(launcher)) return { session: null, error: `launcher ${launcher || '?'} is not available` };
  const env = { ...agentEnv(process.env, false), PWD: root };   // an export reads a stored session and needs no credential
  delete env.OPENCODE_CONFIG_CONTENT;
  let error = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // OpenCode exits before a pipe drains; a file makes its stdout writes synchronous.
      const fd = fs.openSync(tmp, 'w');
      let r;
      try { r = await runExport(launcher, sessionId, runDir, root, env, fd); }
      finally { fs.closeSync(fd); }
      fs.appendFileSync(path.join(runDir, 'export.log'), `[attempt ${attempt}] exit ${r.status} signal ${r.signal || '-'}\n${r.stderr || ''}\n`);
      if (r.error) { error = `export failed: ${r.error.message}`; continue; }
      if (r.signal) { error = `export killed by ${r.signal}`; continue; }
      const text = fs.readFileSync(tmp, 'utf8').trim();
      const start = text.indexOf('{');
      if (r.status !== 0 || start < 0) { error = `export exited with code ${r.status}${text ? '' : ' and no output'}`; continue; }
      let j;
      try { j = JSON.parse(text.slice(start)); } catch (e) { error = `export is not valid JSON: ${e.message}`; continue; }
      error = validateExport(j, sessionId, root, traceText);
      if (error) continue;
      fs.writeFileSync(tmp, JSON.stringify(j) + '\n');
      fs.renameSync(tmp, out);
      return { session: j, error: null };
    } catch (e) { error = e.message; }
    finally { try { fs.unlinkSync(tmp); } catch { /* renamed or absent */ } }
  }
  return { session: null, error };
}

async function finalizeRun(runDir, hint) {
  const meta = readJson(path.join(runDir, 'meta.json'), {}) || {};
  const trace = fs.existsSync(path.join(runDir, 'trace.jsonl')) ? fs.readFileSync(path.join(runDir, 'trace.jsonl'), 'utf8') : '';
  const policy = fs.existsSync(path.join(runDir, 'policy.jsonl')) ? fs.readFileSync(path.join(runDir, 'policy.jsonl'), 'utf8') : '';
  const stderr = fs.existsSync(path.join(runDir, 'stderr.log')) ? fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8') : '';
  const sessionId = sessionIdFromTrace(trace);
  // a run that never got as far as a session (no steps at all) has nothing to export
  const hasSteps = parseJsonl(trace).events.some((e) => e.type === 'step_start');
  const exp = hasSteps ? await exportSession(meta.launcher, sessionId, runDir, meta.root, trace) : { session: null, error: null };
  const guardRequired = Boolean(meta.env && meta.env.OGENTCO_RUN_DIR);
  const marker = readJson(path.join(runDir, 'guard.ready'));
  const guardReady = Boolean(marker && marker.mode === meta.mode && marker.root === meta.root && Number.isInteger(marker.pid) && marker.pid > 0);
  let effective = { ...hint };
  if (guardRequired && !guardReady && effective.status_hint !== 'runner_error') {
    effective = { ...effective, status_hint: 'runner_error', error: 'the guard plugin never attested (no guard.ready in the run directory); nothing this run did was vetted' };
  }
  if (meta.parent_session && sessionId === meta.parent_session) effective = { ...effective, status_hint: 'runner_error', error: 'resume did not fork the parent session' };
  const parsed = parseTrace(trace, policy, { ...effective, expect_provider: meta.provider, export_error: exp.error, started_ms: meta.started ? Date.parse(meta.started) : null }, exp.session);
  const finished = nowIso();
  const started = meta.started ? Date.parse(meta.started) : null;
  const r = {
    run_id: meta.run_id || path.basename(runDir), run_dir: runDir, mode: meta.mode, root: meta.root, launcher: meta.launcher, cloud: Boolean(meta.cloud),
    model_requested: meta.model, parent: meta.parent || null, warnings: meta.warnings || [], name: meta.name || null, attachments: meta.attachments || [],
    started: meta.started || null, finished, duration_s: started ? Math.round((Date.parse(finished) - started) / 1000) : null,
    supervisor_pid: meta.supervisor_pid || null, opencode_pid: meta.opencode_pid || null, guard_attested: guardReady,
    ...parsed,
    stderr_tail: stderr.trim().split('\n').slice(-12).join('\n').trim(),
  };
  writeAtomic(path.join(runDir, 'result.json'), JSON.stringify(r, null, 2) + '\n');
  writeAtomic(path.join(runDir, 'report.md'), renderReport(r));
  writeAtomic(path.join(runDir, 'exit'), `${r.status}\n`);
  releaseFinalize(runDir);
  return r;
}

// ---------------------------------------------------------------------------
// process tree handling (the supervisor)
// ---------------------------------------------------------------------------

export function procStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null; // starttime, field 22 of /proc/pid/stat
  } catch { return null; }
}
/** Descendants of rootPid as [{pid, start}], so a pid reused by an unrelated process can be recognized later. */
function descendantsOf(rootPid) {
  const children = new Map();
  const starts = new Map();
  let entries = [];
  try { entries = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch { return []; }
  for (const d of entries) {
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = parseInt(fields[1], 10);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(parseInt(d, 10));
      starts.set(parseInt(d, 10), fields[19] || null);
    } catch { /* process vanished */ }
  }
  const out = [];
  const stack = [rootPid];
  while (stack.length) {
    const p = stack.pop();
    for (const c of children.get(p) || []) { out.push({ pid: c, start: starts.get(c) || null }); stack.push(c); }
  }
  return out;
}
function signalPid(pid, sig) { try { process.kill(pid, sig); } catch { /* gone */ } }
function signalGroup(pid, sig) { try { process.kill(-pid, sig); } catch { signalPid(pid, sig); } }
/** Signal every snapshot entry whose pid still belongs to the process we saw (same start time). */
function signalSnapshot(entries, sig) {
  for (const e of entries) {
    if (!e || !e.pid) continue;
    if (!e.start || procStart(e.pid) !== e.start) continue; // pid reused by something else
    signalGroup(e.pid, sig);
    signalPid(e.pid, sig);
  }
}
/** Stop an opencode process and everything below it: SIGTERM, a grace period, then SIGKILL. */
function stopProcessTree(pid, snapshot, graceMs, then) {
  const identity = { pid, start: procStart(pid) };
  const all = [...(snapshot || []), ...descendantsOf(pid)];
  signalGroup(pid, 'SIGTERM');
  signalSnapshot(all, 'SIGTERM');
  setTimeout(() => {
    signalSnapshot([identity], 'SIGKILL');
    signalSnapshot([...all, ...(identity.start && procStart(pid) === identity.start ? descendantsOf(pid) : [])], 'SIGKILL');
    then();
  }, graceMs); // referenced on purpose: this timer must keep the process alive until it fires
}

async function supervise(runDir) {
  const meta = readJson(path.join(runDir, 'meta.json'));
  if (!meta) fail(`no meta.json in ${runDir}`);
  const traceFd = fs.openSync(path.join(runDir, 'trace.jsonl'), 'a');
  const stderrFd = fs.openSync(path.join(runDir, 'stderr.log'), 'a');
  meta.supervisor_pid = process.pid;
  meta.supervisor_start = procStart(process.pid);
  let child;
  try {
    child = spawn(meta.launcher, meta.args, { cwd: meta.root, env: { ...agentEnv(process.env, meta.cloud), ...meta.env, PWD: meta.root }, stdio: ['ignore', traceFd, stderrFd], detached: true });
  } catch (e) {
    fs.closeSync(traceFd); fs.closeSync(stderrFd);
    writeAtomic(path.join(runDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
    await finalizeRun(runDir, { status_hint: 'runner_error', error: `could not start ${meta.launcher}: ${e.message}` });
    process.exit(0);
  }
  meta.opencode_pid = child.pid || null;
  meta.opencode_start = child.pid ? procStart(child.pid) : null;
  writeAtomic(path.join(runDir, 'procs.json'), JSON.stringify({ opencode_pid: child.pid, opencode_start: meta.opencode_start, descendants: [] }) + '\n');
  writeAtomic(path.join(runDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  touch(path.join(runDir, 'heartbeat'));

  let hint = { status_hint: null, error: null };
  let done = false;
  let lastSnapshot = [];   // refreshed every heartbeat while healthy, so tool processes are known even after opencode exits
  let killSnapshot = [];   // taken when a kill is ordered
  const heartbeat = setInterval(() => {
    touch(path.join(runDir, 'heartbeat'));
    // the snapshot is refreshed only while the run is healthy: once a kill has been ordered the last
    // healthy snapshot is what must be killed, and a refresh would record an emptying tree
    if (child.pid && !hint.status_hint && procStart(child.pid) === meta.opencode_start && alive(child.pid)) {
      lastSnapshot = descendantsOf(child.pid);
      // persisted so that a recovery after the supervisor's own death can still stop tool processes
      try { writeAtomic(path.join(runDir, 'procs.json'), JSON.stringify({ opencode_pid: child.pid, opencode_start: procStart(child.pid), descendants: lastSnapshot }) + '\n'); } catch { /* ignore */ }
    }
  }, 5000);
  const killRun = (reason, error) => {
    if (hint.status_hint) return;
    hint = { status_hint: reason, error: error || null };
    killSnapshot = child.pid ? descendantsOf(child.pid) : [];
    if (child.pid) stopProcessTree(child.pid, [...lastSnapshot, ...killSnapshot], 5000, () => {});
  };
  const terminatePoll = setInterval(() => {
    const tf = meta.env && meta.env.OGENTCO_TERMINATE_FILE;
    if (tf && fs.existsSync(tf)) {
      const info = readJson(tf, {}) || {};
      killRun('terminated', info.reason || 'stopped by the loop guard');
    }
  }, 1000);
  const timer = setTimeout(() => killRun('timeout', `opencode exceeded the ${meta.timeout} s timeout`), meta.timeout * 1000);
  // the guard plugin must attest that it loaded; an OpenCode that runs on without it is stopped
  const guardRequired = Boolean(meta.env && meta.env.OGENTCO_RUN_DIR);
  const guardDeadline = Date.now() + GUARD_GRACE_S * 1000;
  const guardPoll = guardRequired ? setInterval(() => {
    if (fs.existsSync(path.join(runDir, 'guard.ready'))) { clearInterval(guardPoll); return; }
    if (Date.now() >= guardDeadline) { clearInterval(guardPoll); killRun('runner_error', `the guard plugin did not attest within ${GUARD_GRACE_S} s; the run was stopped as untrusted`); }
  }, 1000) : null;

  const finish = (code, signal, err) => {
    if (done) return;
    done = true;
    clearInterval(heartbeat); clearInterval(terminatePoll); clearTimeout(timer); if (guardPoll) clearInterval(guardPoll);
    try { fs.closeSync(traceFd); } catch { /* ignore */ }
    try { fs.closeSync(stderrFd); } catch { /* ignore */ }
    // a terminate marker that arrived between polls still counts
    const tf = meta.env && meta.env.OGENTCO_TERMINATE_FILE;
    if (!hint.status_hint && !err && tf && fs.existsSync(tf)) {
      const info = readJson(tf, {}) || {};
      hint = { status_hint: 'terminated', error: info.reason || 'stopped by the loop guard' };
    }
    // whatever opencode left behind in its tools' own process groups: terminate, wait, kill, then finalize
    const leftovers = [...lastSnapshot, ...killSnapshot, ...(child.pid ? descendantsOf(child.pid) : [])];
    signalSnapshot(leftovers, 'SIGTERM');
    setTimeout(async () => {
      signalSnapshot(leftovers, 'SIGKILL');
      if (claimFinalize(runDir)) {
        await finalizeRun(runDir, { status_hint: err ? 'runner_error' : hint.status_hint, error: err ? err.message : hint.error, exit_code: code, signal });
      }
      process.exit(0);
    }, leftovers.length ? 1500 : 0); // referenced on purpose: finalization must run before the supervisor exits
  };
  child.on('error', (e) => finish(null, null, new Error(`could not start ${meta.launcher}: ${e.message}`)));
  child.on('exit', (code, signal) => setTimeout(() => finish(code, signal, null), 300));
}

// ---------------------------------------------------------------------------
// run / resume / result
// ---------------------------------------------------------------------------

function startRun(b, opts, { parent = null, sessionId = null } = {}) {
  const runId = newRunId(b.name);
  const runDir = path.join(RUNS_DIR, runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'task.md'), b.task.endsWith('\n') ? b.task : `${b.task}\n`);
  fs.writeFileSync(path.join(runDir, 'contract.md'), b.contract);
  const meta = {
    run_id: runId, name: b.name, mode: b.mode, root: b.root, cloud: b.cloud, provider: b.provider, model: b.model, launcher: b.launcher, tools: b.tools, attachments: b.attachments,
    args: b.argsFor(runDir, runId, sessionId), env: b.envFor(runDir), config: b.configFor(runDir), timeout: b.timeout, terminate_after: b.terminateAfter, warnings: b.warnings,
    started: nowIso(), parent, parent_session: sessionId, supervisor_pid: null, opencode_pid: null, task_bytes: Buffer.byteLength(b.task),
  };
  writeAtomic(path.join(runDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  const logFd = fs.openSync(path.join(runDir, 'supervisor.log'), 'a');
  const sup = spawn(process.execPath, [SELF, 'supervise', runDir], { detached: true, stdio: ['ignore', logFd, logFd], env: process.env });
  sup.unref();
  fs.closeSync(logFd);
  return { runId, runDir };
}

/**
 * A run is abandoned when its supervisor is gone, or when the heartbeat has been silent for
 * two minutes and opencode itself is gone too. A live supervisor with a live opencode is never abandoned.
 */
function abandoned(runDir) {
  const meta = readJson(path.join(runDir, 'meta.json'), {}) || {};
  if (fs.existsSync(path.join(runDir, 'exit'))) return null;
  if (!meta.supervisor_pid) {
    const started = meta.started ? Date.parse(meta.started) : Date.now();
    return Date.now() - started > 120000 ? 'the supervisor never started' : null;
  }
  if (!meta.supervisor_start || procStart(meta.supervisor_pid) !== meta.supervisor_start || !alive(meta.supervisor_pid)) return 'the supervisor process is gone';
  let hbAge = Infinity;
  try { hbAge = Date.now() - fs.statSync(path.join(runDir, 'heartbeat')).mtimeMs; } catch { /* no heartbeat yet */ }
  if (hbAge > 120000 && !(meta.opencode_pid && alive(meta.opencode_pid))) return `no heartbeat for ${Math.round(hbAge / 1000)} s and opencode is gone`;
  return null;
}

/** Stop an abandoned run's opencode and the tool processes it recorded (if still alive), then finalize it, once. */
async function recoverAbandoned(runDir, why) {
  // Own recovery before signaling, so a second caller cannot race a new exporter.
  if (!claimFinalize(runDir)) return;
  try {
    const meta = readJson(path.join(runDir, 'meta.json'), {}) || {};
    const procs = readJson(path.join(runDir, 'procs.json'), {}) || {};
    const recorded = Array.isArray(procs.descendants) ? procs.descendants : [];
    const exporter = procs.exporter;
    const primary = { pid: meta.opencode_pid, start: meta.opencode_start || (procs.opencode_pid === meta.opencode_pid ? procs.opencode_start : null) };
    for (const entry of [primary, exporter]) {
      if (entry?.pid && entry.start && procStart(entry.pid) === entry.start) {
        await new Promise((resolve) => stopProcessTree(entry.pid, entry === exporter ? entry.descendants : recorded, 1500, resolve));
      }
    }
    const remaining = [...recorded, ...(exporter?.descendants || [])];
    signalSnapshot(remaining, 'SIGTERM');
    if (remaining.length) await new Promise((r) => setTimeout(r, 1500));
    signalSnapshot(remaining, 'SIGKILL');
    await finalizeRun(runDir, { status_hint: 'abandoned', error: why });
  } finally { releaseFinalize(runDir); }
}

async function waitForExit(runDir, seconds) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    if (fs.existsSync(path.join(runDir, 'exit'))) return 'done';
    const why = abandoned(runDir);
    if (why) { await recoverAbandoned(runDir, why); if (fs.existsSync(path.join(runDir, 'exit'))) return 'done'; }
    if (Date.now() >= deadline) return 'running';
    await new Promise((r) => setTimeout(r, 1000));
  }
}

function printResult(runDir, asJson, state) {
  const r = readJson(path.join(runDir, 'result.json'));
  if (state === 'running' || !r) {
    const meta = readJson(path.join(runDir, 'meta.json'), {}) || {};
    const id = meta.run_id || path.basename(runDir);
    if (asJson) process.stdout.write(JSON.stringify({ run_id: id, status: 'running', run_dir: runDir, mode: meta.mode, root: meta.root, started: meta.started }, null, 2) + '\n');
    else process.stdout.write(`# oGentCo run ${id} — status: running\nmode: ${meta.mode} · root: ${meta.root} · started ${meta.started}\nThe run is still going in its own supervisor. Fetch it later with:\n  node ${SELF} result ${id} --wait 540\nTrace so far: ${path.join(runDir, 'trace.jsonl')}\n`);
    if (!asJson) process.stdout.write(`OGENTCO_RUN=${id} STATUS=running\n`);
    return 0;
  }
  process.stdout.write(asJson ? JSON.stringify(r, null, 2) + '\n' : renderReport(r));
  if (!asJson) process.stdout.write(`OGENTCO_RUN=${r.run_id} STATUS=${r.status}\n`);
  return r.status === 'ok' ? 0 : 1;
}

/** The OpenCode session a finished run recorded (result.json first, then the trace). */
function sessionOfRun(runDir) {
  const r = readJson(path.join(runDir, 'result.json'), null);
  if (r && r.session_id) return r.session_id;
  try { return sessionIdFromTrace(fs.readFileSync(path.join(runDir, 'trace.jsonl'), 'utf8')); } catch { return null; }
}

async function cmdRun(opts, resumeFrom = null) {
  let b; let sessionId = null; let parentMeta = null;
  try {
    if (resumeFrom) {
      parentMeta = readJson(path.join(resumeFrom, 'meta.json'));
      if (!parentMeta) throw new Error(`no meta.json in ${resumeFrom}`);
      if (opts.cwd && path.resolve(opts.cwd) !== parentMeta.root) throw new Error(`resume keeps the parent run's root (${parentMeta.root}); start a new run to work in a different directory`);
      if (opts.mode || opts.cloud || opts.model) throw new Error(`resume keeps the parent run's mode (${parentMeta.mode}), backend and model; start a new run to change them`);
      b = buildRun({ ...opts, cwd: parentMeta.root, mode: parentMeta.mode, cloud: parentMeta.cloud, model: parentMeta.model ? `${parentMeta.provider}/${parentMeta.model}` : undefined });
      if (b.provider !== parentMeta.provider || b.model !== parentMeta.model || b.launcher !== parentMeta.launcher || parentMeta.config?.plugin?.[0] !== pathToFileURL(GUARD).href) throw new Error('resume keeps the parent backend, model, launcher and guard; restore that configuration or start a new run');
      sessionId = sessionOfRun(resumeFrom);
      if (!sessionId) throw new Error(`run ${parentMeta.run_id} left no OpenCode session to resume`);
      const result = readJson(path.join(resumeFrom, 'result.json'));
      if (!fs.existsSync(path.join(resumeFrom, 'exit')) || !result?.guard_attested || result.status === 'runner_error') throw new Error('resume requires a finished, attested parent run');
      const parentTrace = fs.readFileSync(path.join(resumeFrom, 'trace.jsonl'), 'utf8');
      const exported = readJson(path.join(resumeFrom, 'session.json'));
      const problem = validateExport(exported, sessionIdFromTrace(parentTrace), parentMeta.root, parentTrace);
      if (sessionId !== sessionIdFromTrace(parentTrace) || problem || result.provider !== parentMeta.provider) throw new Error(`parent session cannot be verified: ${problem || 'session/provider mismatch'}`);
    } else b = buildRun(opts);
  } catch (e) { fail(e.message); }
  for (const w of b.warnings) process.stderr.write(`ogentco: warning: ${w}\n`);
  if (!fs.existsSync(b.launcher)) fail(`launcher not found: ${b.launcher}; install OpenCode (npm install -g opencode-ai) or set OGENTCO_LAUNCHER`);
  if (!fs.existsSync(GUARD)) fail(`guard plugin missing: ${GUARD}`);
  const { runId, runDir } = startRun(b, opts, { parent: parentMeta ? parentMeta.run_id : null, sessionId });
  if (opts.detach) {
    if (opts.json) process.stdout.write(JSON.stringify({ run_id: runId, status: 'detached', run_dir: runDir, mode: b.mode, root: b.root, fetch: `node ${SELF} result ${runId} --wait 540` }, null, 2) + '\n');
    else process.stdout.write(`oGentCo run ${runId} started in its own supervisor (mode ${b.mode}, root ${b.root}).\nFetch the result with: node ${SELF} result ${runId} --wait 540\nOGENTCO_RUN=${runId} STATUS=detached\n`);
    return 0;
  }
  const state = await waitForExit(runDir, b.wait);
  return printResult(runDir, Boolean(opts.json), state);
}

async function cmdResult(opts) {
  const runDir = findRunDir(opts._[1]);
  const seconds = opts.wait !== undefined ? Math.max(0, parseInt(opts.wait, 10) || 0) : 0;
  const state = fs.existsSync(path.join(runDir, 'exit')) ? 'done' : await waitForExit(runDir, seconds);
  return printResult(runDir, Boolean(opts.json), state);
}

// ---------------------------------------------------------------------------
// status / list / plan / parse
// ---------------------------------------------------------------------------

function probe(url, ms = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const req = http.get(url, { timeout: ms }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => { try { const j = JSON.parse(body); done({ reachable: true, models: (j.data || []).map((m) => m.id) }); } catch { done({ reachable: false, error: 'unparseable response' }); } });
      });
      req.on('timeout', () => { req.destroy(); done({ reachable: false, error: 'timeout' }); });
      req.on('error', (e) => done({ reachable: false, error: e.message }));
    } catch (e) { done({ reachable: false, error: e.message }); }
  });
}

/** `status --cloud`: what a cloud run needs. The credential itself belongs to OpenCode and is only tested by a run. */
function cmdStatusCloud(opts) {
  const launcher = launcherFor(true);
  let version = null;
  if (fs.existsSync(launcher)) {
    try { const r = spawnSync(launcher, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' }); version = (r.stdout || '').trim().split('\n').pop() || null; } catch { version = null; }
  }
  const s = {
    launcher: { path: launcher, exists: fs.existsSync(launcher) }, opencode_version: version, node: process.version,
    guard: { path: GUARD, exists: fs.existsSync(GUARD) }, policy: { file: POLICY_FILE, file_loaded: NAMES.loaded, error: NAMES.error },
    cloud: { provider: CLOUD_PROVIDER, model: DEFAULTS.cloudModel }, runs_dir: RUNS_DIR,
  };
  s.ready = Boolean(s.launcher.exists && s.guard.exists && !NAMES.error);
  if (opts.json) process.stdout.write(JSON.stringify(s, null, 2) + '\n');
  else {
    process.stdout.write(`oGentCo status for cloud runs: ${s.ready ? 'ready' : 'NOT ready'}\n`);
    process.stdout.write(`  launcher: ${launcher} (${s.launcher.exists ? 'present' : 'MISSING'}) · opencode ${version || '?'} · node ${process.version}\n`);
    process.stdout.write(`  guard: ${s.guard.exists ? 'present' : 'MISSING'} · policy file: ${NAMES.error ? `ERROR: ${NAMES.error}` : NAMES.loaded ? POLICY_FILE : 'none, built-in protection only'}\n`);
    process.stdout.write(`  cloud model: ${CLOUD_PROVIDER}/${DEFAULTS.cloudModel} (the credential is not checked here; a short run with --cloud tests it)\n`);
  }
  return s.ready ? 0 : 1;
}

async function cmdStatus(opts) {
  if (opts.cloud) return cmdStatusCloud(opts);
  const cfg = ocConfig();
  const prov = cfg.provider && cfg.provider[LOCAL_PROVIDER] ? cfg.provider[LOCAL_PROVIDER] : null;
  const launcher = launcherFor(false);
  const cloudLauncher = launcherFor(true);
  let version = null;
  if (fs.existsSync(launcher)) {
    try { const r = spawnSync(launcher, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' }); version = (r.stdout || '').trim().split('\n').pop() || null; } catch { version = null; }
  }
  const baseUrl = prov && prov.options ? prov.options.baseURL || null : null;
  const defaultModel = defaultModelFor(cfg, LOCAL_PROVIDER);
  const net = process.env.OGENTCO_SKIP_PROBE === '1' ? { reachable: null, skipped: true } : (baseUrl ? await probe(`${baseUrl.replace(/\/$/, '')}/models`) : { reachable: false, error: `no '${LOCAL_PROVIDER}' provider in OpenCode's config` });
  const cfgFile = ocConfigPaths().find((f) => fs.existsSync(f)) || null;
  const s = {
    launcher: { path: launcher, exists: fs.existsSync(launcher) },
    cloud_launcher: { path: cloudLauncher, exists: fs.existsSync(cloudLauncher) },
    opencode_version: version,
    guard: { path: GUARD, exists: fs.existsSync(GUARD) },
    policy: { path: POLICY, exists: fs.existsSync(POLICY), file: POLICY_FILE, file_loaded: NAMES.loaded, error: NAMES.error },
    node: process.version,
    opencode_config: { path: cfgFile, default_model: typeof cfg.model === 'string' ? cfg.model : null, enabled_providers: cfg.enabled_providers || null },
    local_provider: LOCAL_PROVIDER,
    local_providers: localProviders(cfg),
    local: { provider: LOCAL_PROVIDER, base_url: baseUrl, default_model: defaultModel, ...net, configured_models: prov && prov.models ? Object.keys(prov.models) : [] },
    runs_dir: RUNS_DIR,
    modes: TOOLS_BY_MODE,
  };
  s.ready = Boolean(s.launcher.exists && s.guard.exists && s.policy.exists && !NAMES.error && defaultModel && (net.reachable !== false));
  if (opts.json) process.stdout.write(JSON.stringify(s, null, 2) + '\n');
  else {
    process.stdout.write(`oGentCo status: ${s.ready ? 'ready' : 'NOT ready'}\n`);
    process.stdout.write(`  launcher: ${launcher} (${s.launcher.exists ? 'present' : 'MISSING'}) · opencode ${version || '?'} · node ${process.version}\n`);
    process.stdout.write(`  guard plugin: ${s.guard.exists ? 'present' : 'MISSING'} · config: ${cfgFile || 'MISSING'} · default model: ${LOCAL_PROVIDER}/${defaultModel || '?'}\n`);
    process.stdout.write(`  local provider '${LOCAL_PROVIDER}' at ${baseUrl || '?'}: ${net.skipped ? 'probe skipped' : net.reachable ? `reachable, serving ${(net.models || []).join(', ')}` : `unreachable (${net.error})`}\n`);
    process.stdout.write(`  selectable with --model <provider>/<id>: ${Object.entries(s.local_providers).map(([id, p]) => `${id} → ${p.models.join(', ') || '(no model)'}`).join(' · ') || `(none: add a provider with an http:// baseURL to ${path.join(OC_CFG_DIR, 'opencode.jsonc')})`}\n`);
    process.stdout.write(`  policy file: ${NAMES.error ? `ERROR: ${NAMES.error}` : NAMES.loaded ? POLICY_FILE : 'none, built-in protection only'}\n`);
    process.stdout.write(`  runs: ${RUNS_DIR}\n`);
  }
  return s.ready ? 0 : 1;
}

function cmdList(opts) {
  const n = Math.max(1, parseInt(opts.n ?? opts.limit ?? '15', 10) || 15);
  let dirs = [];
  try { dirs = fs.readdirSync(RUNS_DIR).sort().reverse().slice(0, n); } catch { /* none */ }
  if (!dirs.length) { process.stdout.write(opts.json ? '[]\n' : `no runs under ${RUNS_DIR}\n`); return 0; }
  const rows = dirs.map((d) => {
    const dir = path.join(RUNS_DIR, d);
    const meta = readJson(path.join(dir, 'meta.json'), {}) || {};
    const r = readJson(path.join(dir, 'result.json'), null);
    const status = r ? r.status : (fs.existsSync(path.join(dir, 'exit')) ? fs.readFileSync(path.join(dir, 'exit'), 'utf8').trim() : (abandoned(dir) ? 'abandoned?' : 'running'));
    let task = '';
    try { task = fs.readFileSync(path.join(dir, 'task.md'), 'utf8').split('\n')[0].slice(0, 70); } catch { /* none */ }
    return { id: d, status, mode: meta.mode || '?', duration: r && r.duration_s != null ? `${r.duration_s}s` : '', task };
  });
  if (opts.json) { process.stdout.write(JSON.stringify(rows, null, 2) + '\n'); return 0; }
  for (const r of rows) process.stdout.write(`${r.id}  ${r.status.padEnd(12)} ${r.mode.padEnd(11)} ${r.duration.padEnd(6)} ${r.task}\n`);
  return 0;
}

function cmdPlan(opts) {
  let b;
  try { b = buildRun(opts); } catch (e) { fail(e.message); }
  const runDir = '<run>';
  const out = { mode: b.mode, root: b.root, provider: b.provider, model: b.model, cloud: b.cloud, launcher: b.launcher, guard: GUARD, agent: AGENT_NAME, tools: b.tools, attachments: b.attachments, timeout: b.timeout, wait: b.wait, terminate_after: b.terminateAfter, warnings: b.warnings, runs_dir: RUNS_DIR, run_dir: runDir, args: b.argsFor(runDir, '<run-id>'), config: b.configFor(runDir), env: b.envFor(runDir), contract: b.contract, task_bytes: Buffer.byteLength(b.task), task_head: b.task.slice(0, 200) };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  return 0;
}

function cmdParse(opts) {
  const file = opts._[1];
  if (!file) fail('parse needs a trace file');
  const trace = fs.readFileSync(file, 'utf8');
  const policy = opts['policy-log'] ? fs.readFileSync(opts['policy-log'], 'utf8') : '';
  const session = opts.session ? readJson(opts.session, null) : null;
  const hint = { expect_provider: opts['expect-provider'] || null, exit_code: opts['exit-code'] !== undefined ? parseInt(opts['exit-code'], 10) : null, status_hint: opts['status-hint'] || null, signal: opts.signal || null, started_ms: opts['started-ms'] !== undefined ? parseInt(opts['started-ms'], 10) : null, export_error: opts['export-error'] || null };
  process.stdout.write(JSON.stringify(parseTrace(trace, policy, hint, session), null, 2) + '\n');
  return 0;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const USAGE = `usage: ogentco.mjs <run|resume|result|status|list|plan|parse> [flags]
  run     [--mode read|investigate|implement|full (default investigate)] --cwd DIR (--task TEXT | --task-file F) [--attach FILE]... [--timeout S] [--wait S] [--detach] [--cloud] [--model ID] [--name N] [--json]
  resume  <run-id> (--task TEXT | --task-file F) [flags of run except --cwd; the parent's root is kept]
  result  <run-id> [--wait S] [--json]
  status  [--cloud] [--json]
  list    [-n N] [--json]
  plan    (flags of run)      prints the resolved command, runs nothing
  parse   <trace.jsonl> [--policy-log F] [--session session.json] [--expect-provider P] [--exit-code N] [--signal SIG] [--started-ms MS] [--export-error TEXT]
`;

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const opts = parseArgs(process.argv.slice(2));
  const sub = opts._[0];
  (async () => {
    let code = 0;
    switch (sub) {
      case 'run': code = await cmdRun(opts); break;
      case 'resume': code = await cmdRun(opts, findRunDir(opts._[1])); break;
      case 'result': code = await cmdResult(opts); break;
      case 'status': code = await cmdStatus(opts); break;
      case 'list': code = cmdList(opts); break;
      case 'plan': code = cmdPlan(opts); break;
      case 'parse': code = cmdParse(opts); break;
      case 'supervise': await supervise(opts._[1]); return; // keeps the event loop alive until opencode exits
      default: process.stdout.write(USAGE); code = sub ? 2 : 0;
    }
    process.exit(code);
  })().catch((e) => fail(e.message, 2));
}
