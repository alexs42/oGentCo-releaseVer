---
description: Delegate a bounded coding task to OpenCode on a local model under a permission mode (oGentCo), or check, list, fetch and resume oGentCo runs
argument-hint: "[--mode read|investigate|implement|full] [--cwd DIR] [--detach] [--cloud] [--timeout S] [--wait S] [--task-file F] [--model PROVIDER/ID] [--attach PATH ...] <task>   |   status [--cloud]   |   result <run-id> [--wait S]   |   list   |   resume <run-id> <task>"
allowed-tools: Bash(node:*), Agent
---

`/oGentCo` hands a bounded coding task to the OpenCode coding agent, which runs headless on a local model under a permission mode, through the `ogentco` subagent. The `ogentco-runtime` skill documents the modes, the run directory and the handling of results; read it before routing anything unusual.

Raw user request:
$ARGUMENTS

Routing:

- If the request is `status [--cloud]`, `list`, `result <run-id> [--wait S]`, or `resume <run-id> <task>`, run the runner directly from this thread with one Bash call and show its output: `node "$HOME/.claude/skills/ogentco-runtime/scripts/ogentco.mjs" <subcommand> ...`. For `resume`, pass the task with `--task`. The subagent forwards only `run`.
- Otherwise invoke the `ogentco` subagent through the `Agent` tool (`subagent_type: "ogentco"`), forwarding the raw request as the prompt. Show its output to the user verbatim, without paraphrase or added commentary.
- `ogentco` is a subagent, not a skill. Do not call `Skill(ogentco)` or `Skill(oGentCo)`; the skill named `ogentco-runtime` is documentation, not an entry point.
- `--mode`, `--cwd`, `--detach`, `--cloud`, `--timeout`, `--wait`, `--task-file`, `--model` and `--attach` are routing flags for the runner; leave them in the forwarded request and do not treat them as part of the task text.
- Without `--mode`, the subagent uses `implement` for a task that asks for a change and `investigate` for any other task. `full` is used only when the user wrote it.
- `--cloud` sends the run to a cloud provider. Add it only when the user wrote it. Forward `--model` when the user wrote it; never add one.
- For a task longer than about 32 KB, write it to a file first and pass `--task-file <path>` in the forwarded request.
- A run that is still going prints `STATUS=running` and its run id. Fetch it later with `/oGentCo result <run-id> --wait 540`; never assume that it finished.
- If the runner reports that OpenCode is missing, that the policy file is faulty, or that the model server cannot be reached, stop and tell the user what the message says; do not retry.
- If the user supplied no request, ask what OpenCode should do.
