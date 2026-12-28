#!/usr/bin/env node
/**
 * ogentco-policy.mjs — the permission policy behind every oGentCo run.
 *
 * An oGentCo run gives the OpenCode coding agent one of four permission modes. The
 * run's inline OpenCode config removes the tools a mode does not include (permission
 * `deny` and a `tools` map); this module vets the calls that remain. It is a pure
 * decision function so that the OpenCode plugin (plugin/ogentco-guard.js), the
 * offline test harness, and the CLI at the bottom of this file all share one
 * implementation. The shell parser and the shell rules derive from piGent's
 * (https://github.com/alexs42/piGent-releaseVer); the tool names, the argument fields
 * (`filePath`, `command`, `workdir`) and the path resolution are OpenCode's.
 *
 *   decide(mode, root, toolName, args) -> { allow, category, reason }
 *
 * Path rules are deterministic: `filePath` is resolved as OpenCode resolves it (an
 * absolute path as given, a relative path against the workspace root, which is the
 * session directory), with `~` and `file://` additionally expanded as a stricter
 * reading, canonicalized through the deepest existing ancestor (following dangling
 * symlinks by hand) so a link cannot lead outside the root, and compared
 * case-insensitively when the root's filesystem is case-insensitive (a Windows mount
 * under WSL is).
 *
 * Shell rules are textual. The command line is split into simple commands (quotes,
 * backslashes, `;` `&&` `||` `|` `&` `(` `)` and newlines honored; heredoc bodies
 * skipped; `$(…)`, backticks and `<(…)` captured). `investigate` refuses every
 * substitution and every executable that is not on a read-only allowlist, and checks
 * the write options of the commands that are; `implement` vets substitution bodies
 * recursively and refuses destructive forms; `full` retains protected-path checks. Below
 * `full`, a bash `workdir` must lie under the root, and relative paths in the command
 * are resolved against it.
 *
 * Protected names are a short built-in list plus those of an optional policy file (see POLICY_FILE).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODES = ['read', 'investigate', 'implement', 'full'];
/** OpenCode tool names, as the model sees them with everything enabled, plus the ones other
 *  configurations may add. Anything not listed here is unknown and refused below `full`. */
export const READ_TOOLS = ['read', 'glob', 'grep', 'list'];
export const EDIT_TOOLS = ['edit', 'write'];
/** Tools whose arguments cannot be vetted per path (whole patches) or that reach outside the workspace. */
export const FULL_ONLY_TOOLS = ['patch', 'multiedit', 'apply_patch', 'webfetch', 'websearch', 'codesearch', 'task', 'skill', 'todowrite', 'todoread', 'lsp', 'batch'];
/** Never usable headless: OpenCode auto-rejects the question and ends the run. */
export const NEVER_TOOLS = ['question', 'patch', 'multiedit', 'apply_patch', 'batch'];
export const ALL_TOOLS = [...READ_TOOLS, 'bash', ...EDIT_TOOLS, ...FULL_ONLY_TOOLS];
export const TOOLS_BY_MODE = {
  read: [...READ_TOOLS],
  investigate: [...READ_TOOLS, 'bash'],
  implement: [...READ_TOOLS, 'bash', ...EDIT_TOOLS],
  full: ALL_TOOLS.filter((t) => !NEVER_TOOLS.includes(t)),
};
/** OpenCode permission keys the run sets explicitly, so that no `ask` can ever occur headless. */
export const PERMISSION_KEYS = ['read', 'glob', 'grep', 'list', 'edit', 'bash', 'webfetch', 'websearch', 'codesearch', 'task', 'skill', 'lsp', 'question', 'external_directory', 'doom_loop'];

/** The `permission` block of the run's agent for a mode. */
export function permissionFor(mode) {
  const p = {};
  for (const k of PERMISSION_KEYS) {
    if (['read', 'glob', 'grep', 'list', 'external_directory', 'doom_loop'].includes(k)) p[k] = 'allow';
    else if (k === 'edit') p[k] = (mode === 'implement' || mode === 'full') ? 'allow' : 'deny';
    else if (k === 'bash') p[k] = mode === 'read' ? 'deny' : 'allow';
    else if (k === 'question') p[k] = 'deny';
    else p[k] = mode === 'full' ? 'allow' : 'deny';
  }
  return p;
}

/** The `tools` map of the run's config for a mode: every known tool outside the mode's set is disabled by name. */
export function toolsMapFor(mode) {
  const on = new Set(TOOLS_BY_MODE[mode]);
  const map = {};
  for (const t of [...ALL_TOOLS, ...NEVER_TOOLS]) if (!on.has(t)) map[t] = false;
  return map;
}

const RULE = 'This block forbids the action itself, not just this tool; do not attempt it another way.';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Resolve a tool path the way OpenCode's tools do (absolute as given, relative against the
 * session directory, here `cwd`), with `~` and `file://` additionally expanded. OpenCode
 * would write a literal `~` or `file:` entry under the root for those inputs; expanding
 * them is the stricter reading and can only refuse, never admit, a path.
 */
export function normalizePath(input, cwd, home = os.homedir()) {
  let p = String(input ?? '');
  if (p === '~') p = home;
  else if (p.startsWith('~/')) p = path.join(home, p.slice(2));
  if (/^file:\/\//.test(p)) {
    try { p = fileURLToPath(p); } catch { /* leave as is; it will fail containment */ }
  }
  return path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
}

/** The path exactly as OpenCode's tools resolve it: absolute as given, relative against `cwd`, no expansion. */
export function normalizeExact(input, cwd) {
  const p = String(input ?? '');
  return path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
}

/**
 * Real path of the deepest existing ancestor plus the remaining (not yet existing)
 * segments. A dangling symlink is followed by hand, because realpath fails on it and
 * a write through it lands wherever it points.
 */
export function canonicalize(absPath, depth = 0) {
  if (depth > 40) return absPath;
  let probe = absPath;
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      try {
        const st = fs.lstatSync(probe);
        if (st.isSymbolicLink()) {
          const target = path.resolve(path.dirname(probe), fs.readlinkSync(probe));
          return canonicalize(rest.length ? path.join(target, ...rest.reverse()) : target, depth + 1);
        }
      } catch { /* the probe does not exist at all */ }
      const parent = path.dirname(probe);
      if (parent === probe) return absPath;
      rest.push(path.basename(probe));
      probe = parent;
    }
  }
}

function swapCase(s) {
  return s.replace(/[a-zA-Z]/g, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
}

const ciCache = new Map();
/** True when `dir` lives on a case-insensitive filesystem (probed by stat under a case-flipped spelling). */
export function isCaseInsensitiveFs(dir) {
  if (ciCache.has(dir)) return ciCache.get(dir);
  let result = false;
  try {
    const st = fs.statSync(dir, { bigint: true });
    const parts = dir.split(path.sep);
    for (let i = parts.length - 1; i > 0; i--) {
      if (!/[a-zA-Z]/.test(parts[i])) continue;
      const flipped = [...parts];
      flipped[i] = swapCase(parts[i]);
      const alt = flipped.join(path.sep);
      if (alt !== dir) {
        try {
          const st2 = fs.statSync(alt, { bigint: true });
          result = st2.ino === st.ino && st2.dev === st.dev;
        } catch { result = false; }
      }
      break;
    }
  } catch { result = false; }
  ciCache.set(dir, result);
  return result;
}

function fold(p, ci) { return ci ? p.toLowerCase() : p; }

export function isUnderRoot(p, root, caseInsensitive) {
  const a = fold(p, caseInsensitive);
  const r = fold(root, caseInsensitive);
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return a === r || a.startsWith(prefix);
}

// ---------------------------------------------------------------------------
// Protected names
// ---------------------------------------------------------------------------

// Protection every installation has. The optional policy file adds names to it and can never remove one.
const BUILTIN = { protected_files: ['CLAUDE.md'], protected_dirs: ['.git'], unreadable_files: [] };
// Credentials anywhere.
const SECRET_BASENAMES = [/^\.env(\..*)?$/i, /\.pem$/i, /\.key$/i];
// Credentials only in configuration locations (a dot-directory or the home directory itself),
// so an ordinary project fixture named auth.json is not blocked.
const SECRET_IN_CONFIG_DIRS = [/^credentials\.json$/i, /^auth\.json$/i];

/** The policy file: OGENTCO_POLICY_FILE, or policy.json in the ogentco configuration directory. */
export const POLICY_FILE = process.env.OGENTCO_POLICY_FILE
  ? path.resolve(process.env.OGENTCO_POLICY_FILE)
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'ogentco', 'policy.json');

/** A file-name pattern ("*" and "?" are wildcards) as a case-insensitive regular expression. */
function nameRegex(pattern) {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`, 'i');
}

/**
 * Read the policy file. A default location that holds no file means "built-in protection only". Everything
 * else that is wrong (a named file that is missing, invalid JSON, an unknown key, an entry that is not a plain
 * name) is an error, and with an error no run starts and every tool call is refused: a typing mistake in the
 * file must not silently leave something unprotected.
 */
export function loadPolicyFile(file = POLICY_FILE, required = Boolean(process.env.OGENTCO_POLICY_FILE)) {
  const names = { protected_files: [...BUILTIN.protected_files], protected_dirs: [...BUILTIN.protected_dirs], unreadable_files: [...BUILTIN.unreadable_files] };
  const done = (error = null, loaded = false) => ({
    file, loaded, error, names,
    protectedFiles: [...names.protected_files, ...names.unreadable_files].map(nameRegex),   // what may not be read may not be written either
    protectedDirs: names.protected_dirs.map(nameRegex),
    unreadable: names.unreadable_files.map(nameRegex),
  });
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    return e.code === 'ENOENT' && !required ? done() : done(`cannot read the policy file ${file}: ${e.message}`);
  }
  let extra;
  try { extra = JSON.parse(text); } catch (e) { return done(`the policy file ${file} is not valid JSON: ${e.message}`); }
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return done(`the policy file ${file} must hold a JSON object`);
  for (const [key, list] of Object.entries(extra)) {
    if (!Object.hasOwn(names, key)) return done(`the policy file ${file} has an unknown key '${key}'; use ${Object.keys(names).join(', ')}`);
    if (!Array.isArray(list) || list.some((n) => typeof n !== 'string' || !n.trim() || n.includes('/'))) return done(`the policy file ${file}: '${key}' must be a list of names without a slash`);
    names[key].push(...list);
  }
  return done(null, true);
}
export const POLICY = loadPolicyFile();
const POLICY_FILE_FORMS = new Set([POLICY_FILE, canonicalize(POLICY_FILE)].map((p) => p.toLowerCase()));
/** The policy file itself may never be written by an agent: a run must not loosen the rules of the next one. */
function isPolicyFile(absPath) { return POLICY_FILE_FORMS.has(absPath.toLowerCase()); }

/** The protected names in words, for the instructions given to the model. */
export function protectedSummary() {
  const { protected_files: files, protected_dirs: dirs, unreadable_files: unreadable } = POLICY.names;
  return [...files, ...unreadable, ...dirs.map((d) => `anything under ${d}/`), '.env files and keys'].join(', ');
}

/** 'protected-file' | 'secret' | 'protected-dir' | null */
export function protectedCategory(absPath, home = os.homedir()) {
  const segs = absPath.split(path.sep).filter(Boolean);
  const base = segs[segs.length - 1] || '';
  if (isPolicyFile(absPath)) return 'protected-file';
  if (POLICY.protectedFiles.some((r) => r.test(base))) return 'protected-file';
  if (SECRET_BASENAMES.some((r) => r.test(base))) return 'secret';
  if (SECRET_IN_CONFIG_DIRS.some((r) => r.test(base))) {
    const dirSegs = segs.slice(0, -1);
    const inDotDir = dirSegs.some((s) => s.startsWith('.') && s !== '.' && s !== '..');
    const inHome = path.dirname(absPath) === path.resolve(home);
    if (inDotDir || inHome) return 'secret';
  }
  if (segs.some((s) => POLICY.protectedDirs.some((r) => r.test(s)))) return 'protected-dir';
  return null;
}

function allow(category = 'ok') { return { allow: true, category, reason: '' }; }
function block(category, reason) { return { allow: false, category, reason: `${reason} ${RULE}` }; }

/**
 * Every interpretation of a tool path that must pass: the exact runtime resolution (what
 * OpenCode will open) and the expanded one (`~`, `file://`), each lexical and canonical.
 */
function interpretations(rawPath, base) {
  const exact = normalizeExact(rawPath, base);
  const expanded = normalizePath(rawPath, base);
  const out = [exact, canonicalize(exact)];
  if (expanded !== exact) out.push(expanded, canonicalize(expanded));
  return out;
}

/** Vet an edit/write path. */
export function checkPath(mode, root, rawPath, toolName) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return block('invalid-path', `${toolName} was called without a path.`);
  const rootLex = path.resolve(root);
  const rootCanon = canonicalize(rootLex);
  const forms = interpretations(rawPath, rootLex);
  for (const p of forms) {
    const cat = protectedCategory(p);
    if (cat === 'protected-file' || cat === 'protected-dir') return block(cat, `oGentCo policy (mode ${mode}): ${p} is a protected path and is never written by an agent.`);
    if (cat === 'secret') return block(cat, `oGentCo policy (mode ${mode}): ${p} holds credentials and is never touched by an agent.`);
  }
  if (mode !== 'full') {
    const ci = isCaseInsensitiveFs(rootCanon);
    for (const p of forms) {
      const boundary = p === canonicalize(p) ? rootCanon : rootLex;
      if (!isUnderRoot(p, rootLex, ci) && !isUnderRoot(p, rootCanon, ci)) {
        return block('outside-root', `oGentCo policy (mode ${mode}): ${p} is outside the workspace root ${boundary}; only paths under the root may be written.`);
      }
    }
  }
  return allow();
}

/** Vet a read path: credentials and the files the policy file lists as unreadable are never read. */
export function checkRead(mode, root, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return allow();
  for (const p of interpretations(rawPath, path.resolve(root))) {
    if (isUnreadable(p)) return block('secret-read', `oGentCo policy (mode ${mode}): ${p} is not readable by an agent.`);
  }
  return allow();
}

/** Credentials and the files the policy file lists as unreadable are never read, by any tool, in any mode. */
export function isUnreadable(absPath) {
  return protectedCategory(absPath) === 'secret' || POLICY.unreadable.some((r) => r.test(path.basename(absPath)));
}

/** A line of tool output that names an unreadable file (for redacting search and listing results). */
export function namesUnreadable(line, base = '/') {
  const whole = String(line).trim().replace(/:$/, '');
  return [whole, ...whole.split(/[\s:'"`]+/)].some((tok) =>
    tok && interpretations(tok, base).some(isUnreadable));
}

/**
 * Vet a search or listing call (glob, grep, list): the search root and an `include` filter must
 * not name an unreadable file. A recursive search can still match inside such a file, which the
 * guard's output hook redacts afterwards.
 */
export function checkSearch(mode, root, args, toolName) {
  const a = args && typeof args === 'object' ? args : {};
  const rootLex = path.resolve(root);
  const searchBase = typeof a.path === 'string' ? normalizeExact(a.path, rootLex) : rootLex;
  for (const key of ['path', 'include', 'pattern']) {
    const v = a[key];
    if (typeof v !== 'string' || !v.trim()) continue;
    if (key === 'pattern' && toolName === 'grep') continue; // a regex over content, not a path
    for (const p of interpretations(v, key === 'path' ? rootLex : searchBase)) {
      if (isUnreadable(p)) return block('secret-read', `oGentCo policy (mode ${mode}): ${toolName} aimed at ${p} is refused; that file is not readable by an agent.`);
    }
  }
  return allow();
}

// ---------------------------------------------------------------------------
// Shell parsing
// ---------------------------------------------------------------------------

/**
 * Split a bash command line into simple commands with their redirections.
 * Honors single quotes, double quotes and backslashes; splits at ; && || | & ( ) and
 * newlines; skips heredoc bodies; captures command and process substitution bodies.
 * Returns { commands: [{ argv, redirects: [{op, fd, target}], raw }], substitution, subs }.
 */
export function splitCommands(cmd) {
  const s = String(cmd ?? '');
  const out = [];
  const subs = [];
  let substitution = false;
  let cur = { argv: [], redirects: [], raw: '' };
  let tok = '';
  let tokActive = false;
  let q = null;
  let i = 0;
  let pendingHeredocs = [];
  let rawStart = 0;

  const noteSub = (inner) => { substitution = true; subs.push(inner); };
  // capture "$( … )" or "<( … )" bodies; start points just after the "("
  const captureParen = (start) => {
    let depth = 1; let j = start; let qq = null;
    while (j < s.length) {
      const c = s[j];
      if (qq) { if (c === qq) qq = null; else if (c === '\\' && qq === '"') j++; j++; continue; }
      if (c === "'" || c === '"') { qq = c; j++; continue; }
      if (c === '\\') { j += 2; continue; }
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) return { inner: s.slice(start, j), next: j + 1 }; }
      j++;
    }
    return { inner: s.slice(start), next: s.length };
  };
  const captureBacktick = (start) => {
    let j = start;
    while (j < s.length) {
      if (s[j] === '\\') { j += 2; continue; }
      if (s[j] === '`') return { inner: s.slice(start, j), next: j + 1 };
      j++;
    }
    return { inner: s.slice(start), next: s.length };
  };
  // read one shell word starting at j (skipping leading blanks), respecting quotes and capturing substitutions
  const readWordAt = (j) => {
    while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
    let w = ''; let wq = null; let quoted = false;
    while (j < s.length) {
      const c = s[j];
      if (wq === "'") { if (c === "'") wq = null; else w += c; j++; continue; }
      if (wq === '"') {
        if (c === '"') { wq = null; j++; continue; }
        if (c === '\\' && j + 1 < s.length) { w += s[j + 1]; j += 2; continue; }
        if (c === '$' && s[j + 1] === '(') { const r = captureParen(j + 2); noteSub(r.inner); w += '$(…)'; j = r.next; continue; }
        if (c === '`') { const r = captureBacktick(j + 1); noteSub(r.inner); w += '`…`'; j = r.next; continue; }
        w += c; j++; continue;
      }
      if (c === "'" || c === '"') { wq = c; quoted = true; j++; continue; }
      if (c === '\\' && j + 1 < s.length) { w += s[j + 1]; quoted = true; j += 2; continue; }
      if (c === '$' && s[j + 1] === '(') { const r = captureParen(j + 2); noteSub(r.inner); w += '$(…)'; j = r.next; continue; }
      if (c === '`') { const r = captureBacktick(j + 1); noteSub(r.inner); w += '`…`'; j = r.next; continue; }
      if (/[\s;&|<>()]/.test(c)) break;
      w += c; j++;
    }
    return { word: w, next: j, quoted };
  };

  const pushTok = () => { if (tokActive) { cur.argv.push(tok); tok = ''; tokActive = false; } };
  const pushCmd = () => {
    pushTok();
    cur.raw = s.slice(rawStart, i).trim();
    if (cur.argv.length || cur.redirects.length) out.push(cur);
    cur = { argv: [], redirects: [], raw: '' };
    rawStart = i;
  };
  const skipHeredocs = () => {
    for (const { delim, stripTabs, quoted } of pendingHeredocs) {
      const bodyStart = i;
      for (;;) {
        if (i >= s.length) break;
        let nl = s.indexOf('\n', i);
        if (nl === -1) nl = s.length;
        let line = s.slice(i, nl);
        if (stripTabs) line = line.replace(/^\t+/, '');
        i = Math.min(nl + 1, s.length);
        if (line === delim) break;
      }
      if (!quoted) {
        // an unquoted heredoc body expands $(…) and backticks
        const body = s.slice(bodyStart, i);
        for (const m of body.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)/g)) noteSub(m[1]);
        for (const m of body.matchAll(/`([^`]*)`/g)) noteSub(m[1]);
      }
    }
    pendingHeredocs = [];
    rawStart = i;
  };

  while (i < s.length) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = null; else tok += c; tokActive = true; i++; continue; }
    if (q === '"') {
      if (c === '"') { q = null; i++; tokActive = true; continue; }
      if (c === '\\' && i + 1 < s.length) { tok += s[i + 1]; i += 2; tokActive = true; continue; }
      if (c === '$' && s[i + 1] === '(') { const r = captureParen(i + 2); noteSub(r.inner); tok += '$(…)'; tokActive = true; i = r.next; continue; }
      if (c === '`') { const r = captureBacktick(i + 1); noteSub(r.inner); tok += '`…`'; tokActive = true; i = r.next; continue; }
      tok += c; tokActive = true; i++; continue;
    }
    if (c === "'" || c === '"') { q = c; tokActive = true; i++; continue; }
    if (c === '\\') {
      if (i + 1 < s.length) { if (s[i + 1] === '\n') { i += 2; continue; } tok += s[i + 1]; tokActive = true; i += 2; continue; }
      i++; continue;
    }
    if (c === '$' && s[i + 1] === '(') { const r = captureParen(i + 2); noteSub(r.inner); tok += '$(…)'; tokActive = true; i = r.next; continue; }
    if (c === '`') { const r = captureBacktick(i + 1); noteSub(r.inner); tok += '`…`'; tokActive = true; i = r.next; continue; }
    if ((c === '<' || c === '>') && s[i + 1] === '(') { const r = captureParen(i + 2); noteSub(r.inner); tok += `${c}(…)`; tokActive = true; i = r.next; continue; }
    if (c === '(' || c === ')') { pushCmd(); i++; rawStart = i; continue; }
    if (c === '\n') { pushCmd(); i++; if (pendingHeredocs.length) skipHeredocs(); continue; }
    if (c === ';') { pushCmd(); i++; rawStart = i; continue; }
    if (c === '&' && s[i + 1] === '&') { pushCmd(); i += 2; rawStart = i; continue; }
    if (c === '|' && s[i + 1] === '|') { pushCmd(); i += 2; rawStart = i; continue; }
    if (c === '|' && s[i + 1] === '&') { pushCmd(); i += 2; rawStart = i; continue; }
    if (c === '|') { pushCmd(); i++; rawStart = i; continue; }
    if (c === '&' && s[i + 1] === '>') {
      let op = '&>'; let j = i + 2;
      if (s[j] === '>') { op = '&>>'; j++; }
      pushTok();
      const r = readWordAt(j);
      cur.redirects.push({ op, fd: null, target: r.word });
      i = r.next; continue;
    }
    if (c === '&') { pushCmd(); i++; rawStart = i; continue; }
    if (c === '<' || c === '>') {
      let fd = null;
      if (tokActive && /^\d+$/.test(tok)) { fd = tok; tok = ''; tokActive = false; } else pushTok();
      let op = c; let j = i + 1;
      if (c === '>' && s[j] === '>') { op = '>>'; j++; }
      else if (c === '>' && s[j] === '|') { op = '>|'; j++; }
      else if (c === '<' && s[j] === '<') { op = '<<'; j++; if (s[j] === '<') { op = '<<<'; j++; } else if (s[j] === '-') { op = '<<-'; j++; } }
      if (s[j] === '&') {
        // "2>&1", ">&2", ">&-" duplicate a descriptor; ">& file" redirects both streams to a file
        let k = j + 1;
        if (/[\d-]/.test(s[k] || '')) {
          let dup = '&';
          while (k < s.length && /[\d-]/.test(s[k])) { dup += s[k]; k++; }
          cur.redirects.push({ op, fd, target: dup });
          i = k; continue;
        }
        const r = readWordAt(k);
        cur.redirects.push({ op: c === '>' ? '&>' : '<', fd, target: r.word });
        i = r.next; continue;
      }
      const r = readWordAt(j);
      if (op === '<<' || op === '<<-') pendingHeredocs.push({ delim: r.word, stripTabs: op === '<<-', quoted: r.quoted });
      cur.redirects.push({ op, fd, target: r.word });
      i = r.next; continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { pushTok(); i++; continue; }
    tok += c; tokActive = true; i++;
  }
  pushCmd();
  return { commands: out, substitution, subs };
}

function harmlessRedirect(r) {
  if (r.op.startsWith('<')) return true;
  if (r.target === '/dev/null') return true;
  if (r.target.startsWith('&')) return true; // 2>&1, >&2, >&-
  return false;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set(['env', 'nice', 'time', 'timeout', 'command', 'builtin', 'exec', 'nohup', 'xargs']);
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'coproc']);
const HEADERS = new Set(['for', 'case', 'select', 'function', 'esac', 'in']);

/** Strip leading assignments, shell reserved words and wrapper commands; report what was seen. */
export function stripWrappers(argvIn) {
  let argv = [...argvIn];
  const seen = new Set();
  for (;;) {
    while (argv.length && (ASSIGNMENT.test(argv[0]) || RESERVED.has(argv[0]))) argv.shift();
    if (!argv.length) return { argv, seen };
    if (HEADERS.has(argv[0])) { seen.add('header'); return { argv: [], seen }; } // `for x in a b`, `case $x in`: nothing executes here
    const exe = path.basename(argv[0]);
    if (exe === 'sudo' || exe === 'doas') { seen.add('sudo'); return { argv, seen }; }
    if (!WRAPPERS.has(exe)) return { argv, seen };
    seen.add(exe);
    argv.shift();
    if (exe === 'env') {
      while (argv.length) {
        const a = argv[0];
        if (a === '-S' || a === '--split-string' || a.startsWith('--split-string=') || /^-[a-zA-Z]*S/.test(a)) { seen.add('env-S'); return { argv: [], seen }; }
        if (a === '-i' || a === '-' || a === '--ignore-environment' || a === '-0' || a === '--null' || a === '-v' || a === '--debug') { argv.shift(); continue; }
        if (a === '-u' || a === '--unset' || a === '-C' || a === '--chdir') { argv.splice(0, 2); if (a === '-C' || a === '--chdir') seen.add('cd'); continue; }
        if (a.startsWith('--unset=') || a.startsWith('--chdir=') || /^-C./.test(a) || /^-u./.test(a)) { argv.shift(); if (a.startsWith('--chdir=') || /^-C./.test(a)) seen.add('cd'); continue; }
        if (ASSIGNMENT.test(a)) { argv.shift(); continue; }
        break;
      }
    } else if (exe === 'nice') {
      while (argv.length && argv[0].startsWith('-')) { const a = argv.shift(); if (a === '-n' || a === '--adjustment') argv.shift(); }
    } else if (exe === 'time') {
      while (argv.length && argv[0].startsWith('-')) argv.shift();
    } else if (exe === 'timeout') {
      while (argv.length && argv[0].startsWith('-')) { const a = argv.shift(); if (a === '-k' || a === '-s' || a === '--kill-after' || a === '--signal') argv.shift(); }
      if (argv.length) argv.shift(); // the duration
    } else if (exe === 'command' || exe === 'builtin') {
      if (argv.length && /^-[vV]/.test(argv[0])) return { argv: ['command', ...argv], seen }; // a lookup, not an execution
      while (argv.length && argv[0].startsWith('-')) argv.shift();
    } else if (exe === 'exec') {
      while (argv.length && argv[0].startsWith('-')) { const a = argv.shift(); if (a === '-a') argv.shift(); }
    } else if (exe === 'xargs') {
      while (argv.length && argv[0].startsWith('-')) { const a = argv.shift(); if (/^-(I|n|P|d|L|s|E|a)$/.test(a) || a === '--max-args' || a === '--max-procs' || a === '--delimiter') argv.shift(); }
    }
  }
}

const GIT_GLOBAL_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);
const GIT_GLOBAL_FLAG = /^(--no-pager|-p|--paginate|-P|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--html-path|--man-path|--info-path|--version|--help)$/;

/** Return { sub, args } for a git argv after stripping git's global options. */
export function gitSubcommand(argv) {
  let i = 1;
  while (i < argv.length) {
    const a = argv[i];
    if (GIT_GLOBAL_WITH_ARG.has(a)) { i += 2; continue; }
    if ([...GIT_GLOBAL_WITH_ARG].some((g) => a.startsWith(g + '='))) { i += 1; continue; }
    if (/^-[Cc]./.test(a)) { i += 1; continue; } // -Cdir or -ck=v
    if (GIT_GLOBAL_FLAG.test(a)) { i += 1; continue; }
    break;
  }
  return { sub: argv[i] ?? null, args: argv.slice(i + 1) };
}

const INVESTIGATE_ALLOW = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'grep', 'egrep', 'fgrep', 'rg', 'awk', 'gawk', 'sed',
  'diff', 'cmp', 'comm', 'file', 'stat', 'du', 'df', 'pwd', 'echo', 'printf', 'true', 'false', 'test', '[', 'which',
  'type', 'basename', 'dirname', 'realpath', 'readlink', 'date', 'printenv', 'id', 'whoami', 'hostname', 'uname',
  'jq', 'yq', 'xxd', 'od', 'strings', 'md5sum', 'sha256sum', 'sha1sum', 'tree', 'column', 'nl', 'tac', 'rev', 'seq',
  'sleep', 'cd', 'pushd', 'popd', 'find', 'git', 'command', 'env', 'ps', 'pgrep', 'lsof', 'free', 'nproc', 'uptime',
]);
const GIT_READ_ONLY = new Set(['status', 'log', 'diff', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'describe', 'grep', 'shortlog', 'cat-file', 'rev-list', 'name-rev', 'count-objects', 'var', 'check-ignore', 'diff-tree', 'diff-files', 'diff-index', 'for-each-ref', 'show-ref', 'help', 'version']);
const FIND_MUTATORS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls', '-fprint0']);
const SED_INPLACE = (a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place(=|$)/.test(a);
const SED_ADDR = String.raw`(?:\d+|\$|\/(?:[^\/\\]|\\.)*\/)`;
// read-only sed commands: p d = l n N h H g G x, q, and s/// without the w or e flags
const SED_SAFE_PIECE = new RegExp(String.raw`^\s*(?:${SED_ADDR}(?:,${SED_ADDR})?)?\s*!?\s*(?:[pd=lnNhHgGx]|q\d*|s([^\\\s\w])(?:[^\\]|\\.)*?\1(?:[^\\]|\\.)*?\1[gpIimM0-9]*)\s*$`);
const SED_OPTS_WITH_ARG = new Set(['-e', '--expression', '-f', '--file', '-l', '--line-length']);

function sedScripts(argv) {
  const scripts = []; let sawE = false; let firstPositional = null;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-e' || a === '--expression') { sawE = true; scripts.push(argv[i + 1] ?? ''); i++; continue; }
    if (a.startsWith('--expression=')) { sawE = true; scripts.push(a.slice(13)); continue; }
    if (/^-e./.test(a)) { sawE = true; scripts.push(a.slice(2)); continue; }
    if (a === '-f' || a === '--file' || a.startsWith('--file=')) return { scripts, fileScript: true };
    if (SED_OPTS_WITH_ARG.has(a)) { i++; continue; }
    if (a.startsWith('-') && a !== '-') continue;
    if (firstPositional === null) firstPositional = a;
  }
  if (!sawE && firstPositional !== null) scripts.push(firstPositional);
  return { scripts, fileScript: false };
}
function sedReadOnly(argv) {
  if (argv.some(SED_INPLACE)) return 'sed -i edits files in place';
  const { scripts, fileScript } = sedScripts(argv);
  if (fileScript) return 'a sed script file cannot be vetted';
  for (const sc of scripts) {
    for (const piece of sc.split(/[;\n]/)) {
      if (!piece.trim()) continue;
      if (!SED_SAFE_PIECE.test(piece)) return `sed command '${piece.trim().slice(0, 40)}' is not in the read-only subset (p, d, =, s without the w or e flags)`;
    }
  }
  return null;
}

/** Write options of otherwise read-only commands. Returns a reason string or null. */
function investigateWriteOption(exe, argv) {
  const rest = argv.slice(1);
  switch (exe) {
    case 'sort': if (rest.some((a) => a === '-o' || /^--output(=|$)/.test(a) || /^-[a-zA-Z]*o/.test(a))) return 'sort -o writes a file'; break;
    case 'xxd': if (rest.some((a) => a === '-r' || a === '-revert')) return 'xxd -r writes a file'; if (positionals(argv).length >= 2) return 'xxd with an output operand writes a file'; break;
    case 'uniq': if (positionals(argv).length >= 2) return 'uniq with an output operand writes a file'; break;
    case 'yq': if (rest.some((a) => a === '-i' || a === '--inplace' || a === '--in-place')) return 'yq -i edits in place'; break;
    case 'tree': if (rest.some((a) => /^-o/.test(a))) return 'tree -o writes a file'; break;
    case 'awk': case 'gawk':
      if (rest.some((a) => !a.startsWith('-') && /[>|]|system\s*\(/.test(a))) return 'the awk program writes a file or runs a command';
      break;
    case 'sed': return sedReadOnly(argv);
    case 'git': if (rest.some((a) => /^--output(=|$)/.test(a))) return 'git --output writes a file'; break;
    case 'date': if (rest.some((a) => a === '-s' || /^--set(=|$)/.test(a))) return 'date -s changes the clock'; break;
    default: break;
  }
  return null;
}

function isVersionQuery(argv) {
  return argv.length === 2 && /^(--version|-v|-V|version)$/.test(argv[1]);
}
function isTestRunner(argv) {
  const exe = path.basename(argv[0] || '');
  const a = argv;
  if (exe === 'pytest' || exe === 'py.test') return true;
  if ((exe === 'python3' || exe === 'python') && a[1] === '-m' && a[2] === 'pytest') return true;
  if (exe === 'npm' && (a[1] === 'test' || a[1] === 't' || (a[1] === 'run' && /^test(:|$)/.test(a[2] || '')))) return true;
  if (exe === 'npx' && (a[1] === 'jest' || a[1] === 'vitest' || a[1] === 'mocha')) return true;
  if (exe === 'node' && a[1] === '--test') return true;
  if (exe === 'cargo' && a[1] === 'test') return true;
  if (exe === 'go' && a[1] === 'test') return true;
  if (exe === 'make' && a[1] === 'test') return true;
  if (['node', 'npm', 'npx', 'python3', 'python', 'pip', 'pip3', 'git', 'cargo', 'go', 'make', 'rustc', 'gcc', 'java'].includes(exe) && isVersionQuery(a)) return true;
  return false;
}

function gitReadOnly(argv) {
  const { sub, args } = gitSubcommand(argv);
  if (!sub) return true; // bare `git` prints help
  const positional = args.filter((x) => !x.startsWith('-'));
  if (GIT_READ_ONLY.has(sub)) return true;
  if (sub === 'reflog') return positional.length === 0 || positional[0] === 'show';
  if (sub === 'worktree') return positional[0] === 'list';
  if (sub === 'branch') return positional.length === 0 && !args.some((x) => /^-(d|D|m|M|c|C|u|f)$|^--(delete|move|copy|set-upstream-to|unset-upstream|edit-description|force)/.test(x));
  if (sub === 'tag') return positional.length === 0 && !args.some((x) => /^-(d|f|a|s|u|m|F)$|^--(delete|force|annotate|sign|message|file)/.test(x));
  if (sub === 'remote') return positional.length === 0 || (positional.length >= 1 && ['show', 'get-url'].includes(positional[0]));
  if (sub === 'stash') return positional[0] === 'list' || positional[0] === 'show';
  if (sub === 'symbolic-ref') return positional.length <= 1 && !args.some((x) => x === '-d' || x === '--delete');
  if (sub === 'update-ref' || sub === 'replace' || sub === 'notes') return false;
  if (sub === 'config') return args.some((x) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(x)) && !args.some((x) => /^(--unset|--unset-all|--add|--replace-all|--edit|-e|--rename-section|--remove-section)$/.test(x)) && positional.length <= 1;
  return false;
}

const DESTRUCTIVE_EXES = new Set(['kill', 'pkill', 'killall', 'dd', 'mkfs', 'shutdown', 'reboot', 'halt', 'poweroff', 'crontab', 'systemctl', 'service', 'chroot', 'mount', 'umount']);
const WRITE_FORMS = new Set(['touch', 'mkdir', 'rmdir', 'uniq', 'tee', 'rm', 'mv', 'cp', 'truncate', 'install', 'patch', 'ln', 'chmod', 'chown', 'shred', 'rsync', 'dd', 'sed', 'perl', 'awk', 'gawk', 'sort', 'xxd', 'yq', 'tree']);
const FORK_BOMB = /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/;

function rmIsRecursive(argv) {
  return argv.slice(1).some((a) => a === '--recursive' || (/^-[a-zA-Z]+$/.test(a) && /[rR]/.test(a)));
}
function rmTargets(argv) {
  const t = [];
  let dashdash = false;
  for (const a of argv.slice(1)) {
    if (dashdash) { t.push(a); continue; }
    if (a === '--') { dashdash = true; continue; }
    if (a.startsWith('-')) continue;
    t.push(a);
  }
  return t;
}
/** A token and its whitespace- and '='-separated pieces (so "--output=CLAUDE.md" and "w CLAUDE.md" are seen). */
function pieces(tok) {
  const out = [tok];
  for (const p of String(tok).split(/[\s=]+/)) if (p && p !== tok) out.push(p);
  return out;
}

const GIT_OBJECT_READERS = new Set(['show', 'cat-file', 'diff', 'difftool', 'log', 'blame', 'annotate', 'archive', 'rev-parse']);

/**
 * The unreadable file that a shell word names in a place other than the word itself, or null: the path of a
 * Git revision ("HEAD:.env"), which need not exist in the working tree, or a name inside program text
 * ("open('.env')"), which counts only when the file exists.
 */
function unreadableInside(word, base, git) {
  const hit = (name, mustExist) => name && !name.startsWith('-')
    && interpretations(name, base).some((p) => isUnreadable(p) && (!mustExist || fs.existsSync(p)));
  return (git && word.split(':').slice(1).find((p) => hit(p, false)))
    || word.split(/[\s=:'"`(),;<>|&@{}[\]]+/).find((p) => hit(p, true))
    || null;
}

/** The protected path in the "<revision>:<path>" arguments of a git command, or null. */
function protectedRevision(argv) {
  const { sub, args } = gitSubcommand(argv);
  if (!GIT_OBJECT_READERS.has(sub)) return null;
  return args.flatMap((a) => a.split(':').slice(1)).find((p) => p && protectedCategory(path.resolve('/', p))) || null;   // a path inside the repository
}

/** Shell operands retain symlink/.. traversal; path.resolve alone would erase it. */
function shellCanonical(raw, base) {
  let value = String(raw);
  if (value === '~' || value.startsWith('~/')) value = os.homedir() + value.slice(1);
  let current = path.isAbsolute(value) ? path.parse(value).root : canonicalize(base);
  for (const segment of value.split(path.sep)) {
    if (!segment || segment === '.') continue;
    current = segment === '..' ? path.dirname(current) : canonicalize(path.join(current, segment));
  }
  return current;
}

/** Vet a bash command for the given mode. */
export function checkBash(mode, root, command, opts = {}) {
  const depth = opts.depth || 0;
  if (typeof command !== 'string') return block('invalid-command', `oGentCo policy (mode ${mode}): bash was called without a command.`);
  const full = mode === 'full'; // full mode still refuses writes to protected paths and reads of credentials
  if (depth > 4) return block('substitution', `oGentCo policy (mode ${mode}): command substitution nested too deeply to vet.`);
  const rootLex = path.resolve(root);
  const rootCanon = canonicalize(rootLex);
  const ci = isCaseInsensitiveFs(rootCanon);
  // OpenCode's bash tool takes a `workdir`; below full mode it must lie under the root, and
  // relative paths in the command are resolved against it.
  let base = rootLex;
  if (opts.workdir !== undefined && opts.workdir !== null && String(opts.workdir).trim() !== '') {
    const wdForms = interpretations(opts.workdir, rootLex);
    for (const w of wdForms) {
      const cat = protectedCategory(w);
      if (cat) return block(cat === 'secret' ? 'secret-access' : cat, `oGentCo policy (mode ${mode}): workdir ${w} is a protected location.`);
      if (!full && !isUnderRoot(w, rootLex, ci) && !isUnderRoot(w, rootCanon, ci)) {
        return block('outside-root', `oGentCo policy (mode ${mode}): workdir ${w} is outside the workspace root ${rootLex}; run commands under the root.`);
      }
    }
    base = wdForms[0];
  }
  const same = (a, b) => fold(a, ci) === fold(b, ci);
  if (!full && FORK_BOMB.test(command)) return block('destructive', `oGentCo policy (mode ${mode}): fork bomb refused.`);
  const { commands, substitution, subs } = splitCommands(command);

  if (mode === 'investigate' && substitution) {
    return block('substitution', `oGentCo policy (mode investigate): command or process substitution cannot be vetted; write the command without $(…), backticks or <(…).`);
  }
  if (mode === 'implement' || full) {
    for (const inner of subs) { const d = checkBash(mode, root, inner, { ...opts, depth: depth + 1 }); if (!d.allow) return d; }
  }

  const protTok = (tok) => pieces(tok).some((p) => [...interpretations(p, base), shellCanonical(p, base)].some((form) => {
    const cat = protectedCategory(form); return cat === 'protected-file' || cat === 'protected-dir';
  }));
  const vetWrite = (target) => {
    if (/[$*?`{}\[\]]/.test(target)) return block('not-vettable', `oGentCo policy (mode ${mode}): write targets must be explicit paths.`);
    const d = checkPath(mode, base, target, 'bash');
    if (!d.allow && d.category !== 'outside-root') return { ...d, category: d.category.startsWith('protected') ? 'protected-write' : d.category };
    // base resolves operands; the permission boundary always remains the run root.
    const lexical = checkPath(mode, root, normalizeExact(target, base), 'bash');
    return lexical.allow ? checkPath(mode, root, shellCanonical(target, base), 'bash') : lexical;
  };
  let cdSeen = false;
  for (const c of commands) {
    const { argv, seen } = stripWrappers(c.argv);
    if (!full && seen.has('sudo')) return block('sudo', `oGentCo policy (mode ${mode}): sudo/doas are never allowed.`);
    if (seen.has('env-S')) return block('not-vettable', `oGentCo policy (mode ${mode}): env -S hides a command line that cannot be vetted.`);
    if (seen.has('cd')) return block('not-vettable', `oGentCo policy (mode ${mode}): use the bash workdir argument instead of env --chdir.`);
    if (full && seen.has('sudo') && c.argv.some(protTok)) return block('protected-write', `oGentCo policy (mode full): a privileged wrapper naming a protected path cannot be vetted.`);
    // credentials and unreadable files are never named on a command line, in any mode
    for (const tokRaw of [...c.argv, ...c.redirects.map((r) => r.target)]) {
      if (!tokRaw || tokRaw.startsWith('&')) continue;
      for (const p of pieces(tokRaw)) {
        if (p.startsWith('-')) continue;
        for (const form of [...interpretations(p, base), shellCanonical(p, base)]) {
          if (isUnreadable(form)) return block('secret-access', `oGentCo policy (mode ${mode}): ${p} holds credentials or is listed as unreadable, and is never touched by an agent.`);
        }
      }
      const inside = unreadableInside(tokRaw, base, /\bgit\b/.test(command));
      if (inside) return block('secret-access', `oGentCo policy (mode ${mode}): ${inside} holds credentials or is listed as unreadable, and is never touched by an agent.`);
    }
    const exe = argv.length ? path.basename(argv[0]) : null;
    const gitArgv = argv.slice(argv.findIndex((a) => path.basename(a) === 'git'));   // also behind sudo
    const old = path.basename(gitArgv[0] || '') === 'git' ? protectedRevision(gitArgv) : null;
    if (old) return block('protected-file', `oGentCo policy (mode ${mode}): ${old} is a protected file, and its earlier versions are not read from the Git history.`);
    if (exe === 'cd' || exe === 'pushd' || exe === 'popd') return block('not-vettable', `oGentCo policy (mode ${mode}): use the bash workdir argument instead of changing directory inside a command.`);
    // Recursive searches can disclose files whose names never appear in the command.
    // The search tool has a path-aware output hook; arbitrary shell output does not.
    const search = ['grep', 'egrep', 'fgrep', 'rg'].includes(exe) || (exe === 'git' && gitSubcommand(argv).sub === 'grep');
    const contentReader = search || ['cat', 'head', 'tail', 'sed', 'awk', 'gawk', 'sort', 'uniq', 'cut', 'wc', 'xxd', 'od', 'strings', 'jq', 'yq', 'nl', 'tac', 'rev', 'diff', 'cmp', 'comm'].includes(exe);
    const contentOperands = argv.slice(1);
    if (search || ['sed', 'awk', 'gawk', 'jq', 'yq'].includes(exe)) {
      // The first non-option is a pattern/program, not a file operand. Remove
      // only that occurrence: an identical subsequent glob still needs vetting.
      const explicitProgram = contentOperands.some((a) => /^-e|^--(?:regexp|expression)(?:=|$)|^-f|^--file(?:=|$)/.test(a));
      if (explicitProgram) {
        for (let i = contentOperands.length - 2; i >= 0; i--) {
          if (['-e', '--regexp', '--expression'].includes(contentOperands[i])) contentOperands.splice(i + 1, 1);
        }
      } else {
        const program = contentOperands.findIndex((a) => !a.startsWith('-'));
        if (program >= 0) contentOperands.splice(program, 1);
      }
    }
    if (contentReader && contentOperands.some((a) => /[*?{}\[\]]/.test(a) && !a.startsWith('-'))) {
      return block('not-vettable', `oGentCo policy (mode ${mode}): shell content readers need explicit filenames; use the grep tool for searches.`);
    }
    if (search && (exe === 'rg' || exe === 'git' || argv.slice(1).some((a) => /^--(recursive|dereference-recursive)(=|$)|^-[^-]*[rR]/.test(a) || a.startsWith('--directories') || a === '-d'))) {
      return block('secret-access', `oGentCo policy (mode ${mode}): use the guarded grep tool for recursive content searches.`);
    }
    if (exe === 'git') {
      for (let i = 1; i < argv.length; i++) {
        const a = argv[i];
        const dir = a === '-C' || a === '--work-tree' || a === '--git-dir' ? argv[++i] : /^-C./.test(a) ? a.slice(2) : /^--(work-tree|git-dir)=/.test(a) ? a.split('=').slice(1).join('=') : null;
        if (dir !== null) {
          const d = checkPath(mode, root, normalizeExact(dir, base), 'git directory');
          if (!d.allow) return d;
        }
      }
    }

    if (mode === 'investigate' || mode === 'read') {
      const bad = c.redirects.find((r) => !harmlessRedirect(r));
      if (bad) return block('redirect', `oGentCo policy (mode ${mode}): output redirection to ${bad.target} writes a file; investigation is read-only.`);
      if (seen.has('nohup') || seen.has('xargs') || seen.has('exec')) return block('not-allowlisted', `oGentCo policy (mode ${mode}): ${[...seen].filter((x) => x !== 'header').join(', ')} is not in the read-only allowlist.`);
      if (!exe) continue; // assignments, reserved words or a loop header only
      if (isTestRunner(argv)) continue;
      if (!INVESTIGATE_ALLOW.has(exe)) return block('not-allowlisted', `oGentCo policy (mode ${mode}): '${exe}' is not in the read-only allowlist; if the task needs it, the run needs implement mode. Say so in your report.`);
      const w = investigateWriteOption(exe, argv);
      if (w) return block('mutation', `oGentCo policy (mode ${mode}): ${w}; investigation is read-only.`);
      if (exe === 'find' && argv.some((a) => FIND_MUTATORS.has(a))) return block('mutation', `oGentCo policy (mode ${mode}): find with ${argv.find((a) => FIND_MUTATORS.has(a))} can modify files; investigation is read-only.`);
      if (exe === 'git' && !gitReadOnly(argv)) return block('mutation', `oGentCo policy (mode ${mode}): git ${gitSubcommand(argv).sub} changes repository state; investigation is read-only.`);
      continue;
    }

    // implement and full: redirects first, so a bare "> CLAUDE.md" is caught
    const badRedirect = c.redirects.find((r) => !harmlessRedirect(r) && protTok(r.target));
    if (badRedirect) return block('protected-write', `oGentCo policy (mode ${mode}): writing to ${badRedirect.target} is refused; it is a protected path.`);
    for (const r of c.redirects.filter((r) => !harmlessRedirect(r))) {
      const d = vetWrite(r.target); if (!d.allow) return d;
    }
    if (!exe) continue;
    // Ordinary output operands and protected Git paths apply in full mode as well.
    if (exe === 'git' && (['apply', 'checkout', 'restore'].includes(gitSubcommand(argv).sub) || argv.some((a) => /^--output(=|$)/.test(a)))) {
      if (argv.some(protTok)) return block('protected-write', `oGentCo policy (mode ${mode}): git touching a protected path is refused.`);
      for (let i = 1; i < argv.length; i++) if (/^--output(=|$)/.test(argv[i])) {
        const target = argv[i].includes('=') ? argv[i].slice(9) : argv[++i];
        const d = vetWrite(target || ''); if (!d.allow) return d;
      }
    }
    if (WRITE_FORMS.has(exe) && writeFormWrites(exe, argv) && !(exe === 'rm' && rmIsRecursive(argv) && !full)) {
      for (const a of argv.slice(1)) {
        const attached = /^(?:--[^=]+=|-[^-]*o)(.+)$/.exec(a);
        for (const p of pieces(attached ? attached[1] : a)) {
          if (!p || p.startsWith('-')) continue;
          const d = vetWrite(p); if (!d.allow) return d;
        }
      }
    }
    if (full) {
      // full mode: only the protected-path rule applies to the shell
      if (WRITE_FORMS.has(exe)) {
        const hit = argv.slice(1).find((a) => protTok(a));
        if (hit && writeFormWrites(exe, argv)) return block('protected-write', `oGentCo policy (mode full): ${exe} writing ${hit} is refused; it is a protected path.`);
      }
      if (exe === 'git' && argv.some((a) => protTok(a)) && ['apply', 'checkout', 'restore'].includes(gitSubcommand(argv).sub)) return block('protected-write', `oGentCo policy (mode full): git ${gitSubcommand(argv).sub} touching a protected path is refused.`);
      continue;
    }
    if (DESTRUCTIVE_EXES.has(exe) || exe.startsWith('mkfs')) return block('destructive', `oGentCo policy (mode implement): '${exe}' is not allowed.`);
    if (exe === 'rm' && rmIsRecursive(argv)) {
      const targets = rmTargets(argv);
      if (!targets.length) return block('destructive', `oGentCo policy (mode implement): recursive rm without an explicit target cannot be vetted.`);
      if (cdSeen) return block('destructive', `oGentCo policy (mode implement): recursive rm after a directory change cannot be vetted; run rm with a path under the workspace root in its own command.`);
      for (const t of targets) {
        if (/[$*?`{}]/.test(t) || ['/', '~', '.', '..', './', '../', '*', './*'].includes(t)) return block('destructive', `oGentCo policy (mode implement): recursive rm of '${t}' refused; name a concrete path under the workspace root.`);
        const lex = normalizePath(t, base);
        const canon = canonicalize(lex);
        if (same(lex, rootLex) || same(canon, rootCanon) || !isUnderRoot(lex, rootLex, ci) || !isUnderRoot(canon, rootCanon, ci)) {
          return block('destructive', `oGentCo policy (mode implement): recursive rm of '${t}' resolves outside the workspace root or to the root itself.`);
        }
      }
    }
    if (exe === 'git') {
      const { sub, args } = gitSubcommand(argv);
      const positional = args.filter((x) => !x.startsWith('-'));
      if (sub === 'push') return block('destructive', `oGentCo policy (mode implement): git push is outward-facing and is left to the user.`);
      if (sub === 'clean') return block('destructive', `oGentCo policy (mode implement): git clean is refused.`);
      if (sub === 'reset' && args.includes('--hard')) return block('destructive', `oGentCo policy (mode implement): git reset --hard is refused.`);
      if (sub === 'checkout' && positional.includes('.')) return block('destructive', `oGentCo policy (mode implement): git checkout of the whole tree is refused.`);
      if (sub === 'restore' && positional.includes('.')) return block('destructive', `oGentCo policy (mode implement): git restore of the whole tree is refused.`);
      if (sub === 'branch' && args.some((x) => x === '-D' || (x === '--delete' && args.includes('--force')))) return block('destructive', `oGentCo policy (mode implement): forced branch deletion is refused.`);
      if (sub === 'remote' && positional.length && !['show', 'get-url'].includes(positional[0])) return block('destructive', `oGentCo policy (mode implement): changing git remotes is refused.`);
      if (sub === 'apply' && argv.some((a) => protTok(a))) return block('protected-write', `oGentCo policy (mode implement): git apply touching a protected path is refused.`);
      if (args.some((a) => /^--output(=|$)/.test(a)) && argv.some((a) => protTok(a))) return block('protected-write', `oGentCo policy (mode implement): git --output to a protected path is refused.`);
    }
    // a protected file named together with a write form
    if (WRITE_FORMS.has(exe)) {
      const hit = argv.slice(1).find((a) => protTok(a));
      if (hit && writeFormWrites(exe, argv)) return block('protected-write', `oGentCo policy (mode implement): ${exe} writing ${hit} is refused; it is a protected path.`);
    }
  }
  return allow();
}

/** Whether this invocation of a write-capable command actually writes (sed without -i only prints, and so on). */
function writeFormWrites(exe, argv) {
  if (exe === 'sed' || exe === 'perl') return argv.some(SED_INPLACE) || sedScripts(argv).scripts.some((sc) => /(^|[;\n{])\s*(?:[^;\n{]*?)?\b[wW]\s+\S/.test(sc)) || (exe === 'perl' && argv.some((a) => /^-[a-zA-Z]*i/.test(a)));
  if (exe === 'awk' || exe === 'gawk') return argv.some((a) => !a.startsWith('-') && />/.test(a));
  if (exe === 'sort') return argv.some((a) => /^-[^-]*o|^--output(=|$)/.test(a));
  if (exe === 'yq') return argv.some((a) => a === '-i' || a === '--inplace' || a === '--in-place');
  if (exe === 'xxd') return argv.some((a) => a === '-r' || a === '-revert') || positionals(argv).length >= 2;
  if (exe === 'tree') return argv.some((a) => /^-o/.test(a));
  if (exe === 'uniq') return positionals(argv).length >= 2;
  return true;
}
function positionals(argv) { return argv.slice(1).filter((a) => !a.startsWith('-')); }

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * @param {string} mode  read | investigate | implement | full
 * @param {string} root  workspace root (absolute)
 * @param {string} toolName  OpenCode tool name
 * @param {object} args  the tool's arguments as OpenCode passes them to the plugin hook
 */
export function decide(mode, root, toolName, args = {}) {
  if (!MODES.includes(mode)) return block('bad-mode', `oGentCo policy: unknown mode '${mode}'.`);
  if (POLICY.error) return block('bad-policy-file', `oGentCo policy: ${POLICY.error}. No tool call is allowed until the file is corrected.`);
  if (!root || !path.isAbsolute(root)) return block('bad-root', `oGentCo policy: workspace root must be absolute.`);
  if (NEVER_TOOLS.includes(toolName)) return block('tool-not-allowed', `oGentCo policy (mode ${mode}): the '${toolName}' tool cannot be used in a headless run.`);
  if (!TOOLS_BY_MODE[mode].includes(toolName)) {
    return block('tool-not-allowed', `oGentCo policy (mode ${mode}): the '${toolName}' tool is not available in this mode.`);
  }
  const a = args && typeof args === 'object' ? args : {};
  switch (toolName) {
    case 'edit':
    case 'write':
      return checkPath(mode, root, a.filePath, toolName);
    case 'bash':
      return checkBash(mode, root, a.command, { workdir: a.workdir });
    case 'read':
      return checkRead(mode, root, a.filePath);
    case 'glob':
    case 'grep':
    case 'list':
      return checkSearch(mode, root, a, toolName);
    case 'task':
      if (a.task_id) return block('tool-not-allowed', `oGentCo policy (mode ${mode}): task may start a fresh subtask but not reopen a session (task_id) that this run did not create.`);
      return allow();
    default:
      return allow();
  }
}

// ---------------------------------------------------------------------------
// CLI (used by the tests):  node ogentco-policy.mjs decide --mode M --root R --tool T --input '<json>'
//                           node ogentco-policy.mjs batch <cases.jsonl>   (one {mode,root,tool,input} per line)
//                           node ogentco-policy.mjs split "<command>"
// ---------------------------------------------------------------------------

function cliArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1]; if (v !== undefined && !v.startsWith('--')) { out[k] = v; i++; } else out[k] = true; }
    else out._.push(a);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = cliArgs(process.argv.slice(2));
  const sub = args._[0];
  if (sub === 'decide') {
    let input = {};
    try { input = args.input ? JSON.parse(args.input) : {}; } catch (e) { console.error(`bad --input JSON: ${e.message}`); process.exit(2); }
    const d = decide(args.mode || 'investigate', args.root || process.cwd(), args.tool || 'bash', input);
    process.stdout.write(JSON.stringify(d) + '\n');
    process.exit(d.allow ? 0 : 1);
  } else if (sub === 'batch') {
    const lines = fs.readFileSync(args._[1], 'utf8').split('\n').filter((l) => l.trim());
    for (const l of lines) {
      const c = JSON.parse(l);
      const d = decide(c.mode, c.root, c.tool, c.input);
      process.stdout.write(JSON.stringify({ ...c, ...d }) + '\n');
    }
  } else if (sub === 'split') {
    process.stdout.write(JSON.stringify(splitCommands(args._[1] ?? ''), null, 2) + '\n');
  } else {
    console.error('usage: ogentco-policy.mjs decide --mode M --root R --tool T --input JSON | batch cases.jsonl | split "cmd"');
    process.exit(2);
  }
}
