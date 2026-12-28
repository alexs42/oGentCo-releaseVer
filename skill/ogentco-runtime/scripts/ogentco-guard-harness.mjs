#!/usr/bin/env node
/**
 * ogentco-guard-harness.mjs — drive the real guard plugin with exact tool calls and no model.
 *
 *   node ogentco-guard-harness.mjs --mode M --root R [--log F] [--terminate-file T] [--terminate-after N] [--run-dir D] --calls calls.jsonl
 *
 * calls.jsonl holds one {tool, callID, args} per line, optionally with "output": the text the tool
 * produced, which is then passed through tool.execute.after. The harness loads plugin/ogentco-guard.js
 * as OpenCode would (calls the exported plugin function with a fake context, takes the hooks
 * object it returns) and, for each call, invokes tool.execute.before with OpenCode's argument
 * shapes. It prints {"allow":true} (plus "output" after redaction when an output was given) when
 * the hook returned, or {"allow":false,"reason":…} when it threw.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function cliArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const v = argv[i + 1]; if (v !== undefined && !v.startsWith('--')) { out[a.slice(2)] = v; i++; } else out[a.slice(2)] = true; }
    else out._.push(a);
  }
  return out;
}

const args = cliArgs(process.argv.slice(2));
if (!args.calls) { console.error('usage: ogentco-guard-harness.mjs --mode M --root R [--log F] [--terminate-file T] [--terminate-after N] [--run-dir D] --calls calls.jsonl'); process.exit(2); }
if (args.mode) process.env.OGENTCO_MODE = args.mode;
if (args.root) process.env.OGENTCO_ROOT = path.resolve(args.root);
if (args.log) process.env.OGENTCO_POLICY_LOG = args.log;
if (args['terminate-file']) process.env.OGENTCO_TERMINATE_FILE = args['terminate-file'];
if (args['terminate-after']) process.env.OGENTCO_TERMINATE_AFTER = String(args['terminate-after']);
if (args['run-dir']) process.env.OGENTCO_RUN_DIR = path.resolve(args['run-dir']);

const pluginPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'ogentco-guard.js');
const mod = await import(pathToFileURL(pluginPath).href);
const factory = Object.values(mod).find((v) => typeof v === 'function');
if (!factory) { console.error('plugin exports no function'); process.exit(3); }
const hooks = await factory({ project: {}, directory: process.env.OGENTCO_ROOT || process.cwd(), worktree: '/', client: null, $: null });
if (typeof hooks.config === 'function') await hooks.config({});
const before = hooks && hooks['tool.execute.before'];
const after = hooks && hooks['tool.execute.after'];
if (typeof before !== 'function') { console.error('plugin did not return a tool.execute.before hook'); process.exit(3); }

const lines = fs.readFileSync(args.calls, 'utf8').split('\n').filter((l) => l.trim());
for (const line of lines) {
  const call = JSON.parse(line);
  const output = { args: call.args ?? {} };
  try {
    await before({ tool: call.tool, sessionID: 'harness', callID: call.callID ?? null }, output);
    const res = { allow: true };
    if (typeof call.output === 'string' && typeof after === 'function') {
      const out = { title: call.title ?? '', output: call.output, metadata: {} };
      await after({ tool: call.tool, sessionID: 'harness', callID: call.callID ?? null, args: output.args }, out);
      res.output = out.output;
    }
    process.stdout.write(JSON.stringify(res) + '\n');
  } catch (e) {
    process.stdout.write(JSON.stringify({ allow: false, reason: e.message, terminate: /being stopped/.test(e.message) }) + '\n');
  }
}
