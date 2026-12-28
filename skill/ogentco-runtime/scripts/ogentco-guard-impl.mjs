/**
 * ogentco-guard-impl.mjs — the decision logic behind the oGentCo OpenCode plugin.
 *
 * OpenCode loads plugin/ogentco-guard.js (named per run in OPENCODE_CONFIG_CONTENT), which
 * imports this module; the offline harness (ogentco-guard-harness.mjs) loads the plugin the
 * same way OpenCode does. Configuration comes from the environment the runner sets:
 * OGENTCO_MODE, OGENTCO_ROOT, OGENTCO_POLICY_LOG, OGENTCO_TERMINATE_FILE, OGENTCO_TERMINATE_AFTER.
 *
 * On every tool.execute.before the plugin asks the policy. A refused call is thrown as an
 * Error, which OpenCode returns to the model as the tool's error result; the run continues.
 * Every decision is appended to the policy log. When the same refused call repeats
 * OGENTCO_TERMINATE_AFTER times the guard writes the terminate marker, which the supervisor
 * polls and answers by stopping OpenCode.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decide, isUnreadable, namesUnreadable, ALL_TOOLS, NEVER_TOOLS, TOOLS_BY_MODE, permissionFor, normalizeExact } from './ogentco-policy.mjs';

/** Tools whose output lists files or file contents and may therefore expose an unreadable file. */
const SEARCH_TOOLS = new Set(['glob', 'grep', 'list']);

/**
 * Remove from a search or listing result every line that names a credentials file or a file the
 * policy file lists as unreadable, together with the indented match lines that follow it.
 * Returns { text, removed }.
 */
export function redactOutput(text, base = '/') {
  const lines = String(text ?? '').split('\n');
  const kept = [];
  let removed = 0;
  let dropping = false;
  for (const line of lines) {
    if (namesUnreadable(line, base)) { dropping = true; removed++; continue; }
    if (dropping && /^\s+\S/.test(line)) { removed++; continue; }
    dropping = false;
    kept.push(line);
  }
  if (removed) kept.push(`[oGentCo policy: ${removed} line(s) naming credentials or unreadable files were removed from this result]`);
  return { text: kept.join('\n'), removed };
}

/**
 * Remove the sections of a Git patch that belong to unreadable files. A section starts with "diff --git a/x b/x"
 * (or "diff --cc x") and holds only lines that begin with a marker, so its end is unambiguous. Returns { text, removed }.
 */
export function redactPatch(text, root = '/') {
  const kept = [];
  let removed = 0;
  let prefix = null;   // the graph columns of `git log --graph` before the current section, null outside one
  for (const line of String(text ?? '').split('\n')) {
    const head = /^((?:[|*\\/] ?| )*)diff --(?:git|cc|combined) (.+)$/.exec(line);
    if (head) {
      const names = head[2];
      const half = names.slice(0, (names.length - 1) / 2);   // "a/my file b/my file": both halves have the same length
      prefix = [names, half, ...names.split(/\s+/)].some((n) => n && isUnreadable(path.resolve(root, n.replace(/^"|"$/g, '')))) ? head[1] : null;
    } else if (prefix !== null && !/^(?:[ +@\\-]|index |new file|deleted file|old mode|new mode|similarity |dissimilarity |rename |copy |Binary |GIT binary|literal |delta |$)/.test(line.slice(prefix.length))) prefix = null;
    if (prefix === null) kept.push(line); else removed++;
  }
  return { text: kept.join('\n'), removed };
}

export function gistOf(tool, args) {
  const a = args && typeof args === 'object' ? args : {};
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  switch (tool) {
    case 'bash': return one(a.workdir ? `${a.command} [workdir ${a.workdir}]` : a.command);
    case 'read': case 'write': case 'edit': return one(a.filePath);
    case 'glob': case 'grep': return one(`${a.pattern ?? ''} ${a.path ?? ''}`);
    case 'list': return one(a.path);
    case 'webfetch': return one(a.url);
    case 'task': return one(`${a.subagent_type ?? ''}: ${a.description ?? ''}`);
    case 'skill': return one(a.name);
    default: return one(JSON.stringify(a));
  }
}

export function createGuard(env = process.env) {
  const mode = env.OGENTCO_MODE || 'investigate';
  const root = env.OGENTCO_ROOT || process.cwd();
  const logFile = env.OGENTCO_POLICY_LOG || null;
  const terminateFile = env.OGENTCO_TERMINATE_FILE || null;
  const terminateAfter = Math.max(2, parseInt(env.OGENTCO_TERMINATE_AFTER || '5', 10) || 5);
  const counts = new Map();
  const log = (rec) => {
    if (!logFile) return;
    try { fs.appendFileSync(logFile, JSON.stringify(rec) + '\n'); } catch { /* logging never breaks a run */ }
  };
  return {
    mode,
    root,
    terminateAfter,
    /** Decide one call. Returns undefined when allowed, else { block: true, reason, terminate }. */
    onToolCall({ tool, callID, args }) {
      const d = decide(mode, root, tool, args);
      const gist = gistOf(tool, args);
      const rec = { ts: new Date().toISOString(), tool, tool_call_id: callID ?? null, allow: d.allow, category: d.category, gist };
      if (d.allow) { log(rec); return undefined; }
      const key = createHash('sha1').update(`${tool}\0${JSON.stringify(args ?? {})}`).digest('hex');
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      rec.reason = d.reason;
      rec.repeat = n;
      let terminate = false;
      if (n >= terminateAfter) {
        terminate = true;
        rec.terminate = true;
        if (terminateFile) {
          try {
            fs.writeFileSync(terminateFile, JSON.stringify({ reason: `the same refused ${tool} call was repeated ${n} times`, tool, gist, count: n, ts: rec.ts }) + '\n');
          } catch { /* the supervisor also has the timeout */ }
        }
      }
      log(rec);
      return { block: true, reason: d.reason + (terminate ? ' The run is being stopped because this refused call keeps repeating.' : ''), terminate };
    },
  };
}

/**
 * The hooks object an OpenCode plugin returns. Exported so the plugin file stays one line of glue.
 * Creating the hooks writes <run>/guard.ready, the attestation the supervisor requires: a run
 * whose plugin never loaded (OpenCode logs a plugin failure and continues) is never trusted.
 */
export function createHooks(env = process.env) {
  const guard = createGuard(env);
  return {
    // OpenCode invokes config hooks after successful plugin registration. Until this
    // runs, the inline config denies every tool, including when the plugin import fails.
    config: async (cfg) => {
      if (!TOOLS_BY_MODE[guard.mode] || !path.isAbsolute(guard.root)) throw new Error('invalid oGentCo guard configuration');
      if (env.OGENTCO_RUN_DIR) {
        fs.writeFileSync(path.join(env.OGENTCO_RUN_DIR, 'guard.ready'), JSON.stringify({ pid: process.pid, ts: new Date().toISOString(), mode: guard.mode, root: guard.root }) + '\n');
      }
      const permission = { '*': 'deny', ...permissionFor(guard.mode), todowrite: guard.mode === 'full' ? 'allow' : 'deny' };
      cfg.permission = permission;
      cfg.agent ??= {};
      cfg.agent.ogentco ??= {};
      cfg.agent.ogentco.permission = permission;
      cfg.agent.ogentco.disable = false;
      cfg.tools = Object.fromEntries([...ALL_TOOLS, ...NEVER_TOOLS].map((t) => [t, TOOLS_BY_MODE[guard.mode].includes(t)]));
    },
    'tool.execute.before': async (input, output) => {
      const d = guard.onToolCall({ tool: input.tool, callID: input.callID, args: output.args });
      if (d && d.block) throw new Error(d.reason);
    },
    'tool.execute.after': async (input, output) => {
      if (!output || typeof output.output !== 'string') return;
      if (input.tool === 'bash') {
        const { text, removed } = redactPatch(output.output, guard.root);
        if (removed) output.output = `${text}\n[oGentCo policy: ${removed} line(s) from credentials or unreadable files were removed from this patch]`;
        if (removed && typeof output.metadata?.output === 'string') output.metadata.output = redactPatch(output.metadata.output, guard.root).text;   // the copy OpenCode keeps in its log
        return;
      }
      if (!SEARCH_TOOLS.has(input.tool)) return;
      const base = typeof input.args?.path === 'string' ? normalizeExact(input.args.path, guard.root) : guard.root;
      const { text, removed } = redactOutput(output.output, base);
      if (removed) output.output = text;
    },
  };
}
