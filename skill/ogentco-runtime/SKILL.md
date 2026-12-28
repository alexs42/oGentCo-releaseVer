---
name: ogentco-runtime
description: Runtime contract for oGentCo, which lets Claude Code delegate a bounded coding task to the OpenCode coding agent running headless on a local model under a permission mode (read, investigate, implement, full). Preloaded by the `ogentco` subagent; read it when routing an /oGentCo request, interpreting an oGentCo report, or deciding whether a task suits oGentCo.
allowed-tools: Bash
---

# oGentCo runtime

oGentCo runs the OpenCode coding agent (npm `opencode-ai`) headless on a local model and returns a report. OpenCode executes whatever tools it is given, so every run carries a permission mode that is enforced before each tool call. Claude Code reaches oGentCo through the `ogentco` subagent, which makes one call to the runner and returns the output unchanged. The user reaches it through `/oGentCo`.

Files, all under `~/.claude/skills/ogentco-runtime/`:

| File | Role |
|---|---|
| `scripts/ogentco.mjs` | The runner: `run`, `resume`, `result`, `status`, `list`, `plan`, `parse` |
| `scripts/ogentco-policy.mjs` | The permission policy: path rules and the shell-command parser |
| `scripts/ogentco-guard-impl.mjs` | The decision logic the plugin applies to every tool call |
| `plugin/ogentco-guard.js` | The OpenCode plugin, loaded for each run through the inline configuration |
| `scripts/ogentco-guard-harness.mjs` | Feeds exact tool calls to the plugin without a model; used by the tests |

## Permission modes

| Mode | OpenCode tools enabled | `edit` and `write` | `bash` |
|---|---|---|---|
| `read` | read, glob, grep, list | removed | removed |
| `investigate` (default) | the same, and bash | removed | only a read-only allowlist of commands runs |
| `implement` | the same, with edit and write | only under the workspace root | destructive forms and writes outside the root refused |
| `full` | also webfetch, websearch, task, skill, todowrite and similar | anywhere except protected paths | unrestricted, except writes to protected paths and reads of credentials |

The workspace root is the run's `--cwd`. Below `full`, the `workdir` of a shell command must lie under it. The tools `patch`, `multiedit`, `apply_patch`, `batch` and `question` are refused in every mode.

Enforcement has three layers:

1. **Configuration.** The run's inline OpenCode configuration is merged last, over the global and the project configuration. It starts with every tool disabled. It also fixes what a project could otherwise turn against the run: the provider definition (copied from the global configuration), the model, sharing, snapshots, formatters, language servers and the shell. Every permission is set to `allow` or `deny`, because OpenCode rejects an open question in a headless run and then ends the run.
2. **Guard plugin.** The plugin writes the marker `guard.ready`, enables the tools of the mode, and vets each call. It returns a refusal to the model as an error beginning "oGentCo policy", and it removes lines that name unreadable files from search results. OpenCode continues when a plugin fails to load, so the supervisor stops a run whose guard has not attested within 45 seconds (`OGENTCO_GUARD_GRACE`), and the run ends as `runner_error`.
3. **Contract.** The text added to the system prompt states that a refusal forbids the action itself, not merely the tool.

**Path rules are deterministic.** Each path is judged as OpenCode resolves it and also with `~` and `file://` expanded, resolved through symbolic links so that a link cannot lead outside the root, and compared without regard to case when the filesystem ignores case. Protected paths are refused in every mode, including `full`: `CLAUDE.md`, anything under `.git/`, credentials (`.env` and variants, `*.pem`, `*.key` anywhere; `credentials.json` and `auth.json` in a dot-directory or directly in the home directory), the names listed in the policy file, and the policy file itself. Credentials, and the files that the policy file lists as unreadable, cannot be read by any tool or named in a shell command, also not inside program text when the file exists.

**Shell rules are textual.** Commands are parsed, not sandboxed.

- Every mode refuses `cd`, `pushd`, `popd` and `env --chdir` (use the `workdir` field of the bash tool), `env -S`, recursive content searches such as `grep -r` and `rg` (use the grep tool), and wildcards as content operands, such as `cat *.md`.
- Every mode refuses `<revision>:<path>` arguments of Git, as in `git show HEAD:.env`, for unreadable files and for all protected paths. The guard removes the sections of unreadable files from Git patches in shell output.
- `investigate` also refuses command and process substitution, output redirection to files, and every executable that is not on a read-only allowlist, together with the write options of allowlisted commands, such as `sort -o` and `sed -i`.
- `implement` also refuses `sudo`, `git push`, `git reset --hard`, `git clean`, changes to remotes, recursive `rm` outside the root, `kill`, `dd`, and write commands whose operands lie outside the root. It vets substitution bodies by the same rules.

Names that appear only while a command runs are not seen: `find -exec`, `xargs`, shell variables, and Git output that is piped into another command.

A script that the model runs can still write files, so `investigate` protects against accidental changes by a cooperative model, and `implement` treats programs as trusted code. Where real isolation is required, use a tool that has a kernel-enforced sandbox.

**Loop guard.** The fifth identical refused call stops the run with status `terminated`.

## The policy file

`~/.config/ogentco/policy.json` (or `OGENTCO_POLICY_FILE`) adds names to the built-in protection. Its keys are `protected_files`, `protected_dirs` and `unreadable_files`, each a list of names in which `*` and `?` are wildcards. With a faulty file no run starts and every tool call is refused; report the error to the user and do not edit the file.

## The runner

```
node "$HOME/.claude/skills/ogentco-runtime/scripts/ogentco.mjs" run --mode implement --cwd /path/to/project --task-file task.md
```

Flags of `run`:

| Flag | Meaning |
|---|---|
| `--mode` | `read`, `investigate` (default), `implement` or `full` |
| `--cwd DIR` | Workspace root; the current directory by default |
| `--task TEXT`, `--task-file FILE` | The task; one of the two is required |
| `--attach FILE` | Attach a file to the first message; repeatable; images need a vision-capable model; protected files are refused; OpenCode delivers only the beginning of a long text file, so ask the run to read on or to search it |
| `--timeout S`, `--wait S` | Limit of the run (3600) and time the caller waits (540) |
| `--detach` | Return the run id at once |
| `--model PROVIDER/ID` | Use another local provider or model for this run |
| `--cloud` | Use the cloud provider; only when the user asked for it |
| `--name LABEL`, `--json` | Label the run; print `result.json` in place of the report |

`run` starts a detached supervisor that owns OpenCode, the timeout and the report, so the run survives the end of whoever launched it. The run directory, `~/.cache/ogentco/runs/<id>/`, holds `task.md`, `contract.md`, `meta.json` (with the inline configuration), `trace.jsonl`, `stderr.log`, `policy.jsonl`, `session.json` (the exported session, the only place where OpenCode names the provider and the model), `heartbeat`, `result.json`, `report.md`, and `exit`, which is written last.

`run` prints the report and ends with `OGENTCO_RUN=<id> STATUS=<status>`. The statuses are `ok`, `error`, `timeout`, `terminated`, `abandoned`, `runner_error` and, while the run continues, `running`. A shell command that exits with a non-zero code is recorded on the call and does not fail the run.

Other subcommands:

- `resume <id> --task …` continues a finished run's session as a new run. The mode, root, model and backend stay the same.
- `result <id> [--wait S]` fetches a report.
- `status [--json]` checks OpenCode, the guard, the policy file and the local model server. `status --cloud` checks a cloud-only setup, without testing the credential. `opencode ?` in the output means that the version query timed out, which is harmless.
- `list` shows recent runs.
- `plan` prints the resolved command and configuration and runs nothing.
- `parse <trace.jsonl> [--session session.json]` prints the result that a trace produces.

## Rules for the caller

- **Trust the run directory, not the subagent's return.** `STATUS=running` means that the run continues; fetch it later with `result <id> --wait 540`. It does not mean failure.
- **Do not start more runs at once than the model server can answer.** Further requests wait without output until a slot is free, and the waiting time counts toward `--timeout`.
- **Write long tasks to a file.** A task above about 32 KB does not fit into the subagent's shell call; pass it with `--task-file`.
- **Keep untrusted content out of `implement` and `full`.** Local runs do not receive variables that look like credentials, but a shell started by the model can read start-up files that export them.
- **Use `--cloud` only when the user asked for it.** A local run that is answered by another provider ends as `runner_error`.
- **State the result you need.** Name the output files, set a word limit, say which packages exist, and ask for the complete result in the final message, because the report contains only the last message of the model.
- **Check the result.** Review changed files, and verify counts, sums and figures independently.

## Known behaviour of OpenCode

- OpenCode installs its plugin package from the npm registry on first use, which can take longer than the guard's time limit. `npm install --prefix ~/.config/opencode @opencode-ai/plugin` installs it beforehand.
- The file search tools need ripgrep (`rg`).
- After a run, the runner exports the session to verify the provider. An export that takes longer than 45 seconds (`OGENTCO_EXPORT_TIMEOUT`) is tried once more; after that, the run is reported as `error` even when the task finished.
- OpenCode takes its working directory from the variable `PWD` when that variable is set. The runner sets it to the workspace root.
- OpenCode reads its standard input to the end before it starts. The runner closes it; an `opencode run` call typed into a tool shell can wait forever without `< /dev/null`.
- `--pure` disables every external plugin, including the guard. The runner never passes it.
- In `full` mode the `task` tool may start subtasks. Their tool calls pass the same guard and appear in `policy.jsonl`, but not in `trace.jsonl`.
