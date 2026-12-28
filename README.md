# oGentCo

**oGentCo lets Claude Code hand a coding task to a second AI agent, and limits what that agent can do to your files.**

The second agent is [OpenCode](https://opencode.ai), a free, open-source coding agent. OpenCode can work with a language model on your own computer or with a model from a cloud provider. You describe a task in Claude Code, OpenCode carries it out, and Claude Code shows you OpenCode's report.

People use oGentCo for three reasons:

- **To save Claude usage.** Routine work, such as searching many files or writing a first draft of a script, can run on a local model at no cost per use.
- **To keep files on their own hardware.** With a local model, OpenCode sends file contents only to your own model server. Your task text and OpenCode's report still pass through Claude Code.
- **To get a second opinion.** A different model looks at the same problem.

## What happens when you use it

You type a task in Claude Code, for example:

```
/oGentCo Find out why the test in test_checkout.py fails. Do not change anything.
```

1. Claude Code passes the task to oGentCo.
2. oGentCo starts OpenCode in the background, in your project folder.
3. OpenCode works on the task step by step. In each step the model asks to read a file, run a command or change a file.
4. oGentCo checks every step before it happens. A step that is not allowed does not happen, and the model is told why.
5. When OpenCode has finished, oGentCo writes a report, and Claude Code shows it to you.

The report contains OpenCode's answer, every step it took and every step that was blocked. This is a shortened example:

```
# oGentCo run 20261227-185356-ac8b2d — status: ok
mode: investigate · root: /home/you/webshop · model: local/your-model-name

## Final message
The test expects the total price as a number, but load_prices() returns the prices as text...

## Tool calls (3)
1. read — test_checkout.py [ok]
2. bash — pytest test_checkout.py [ok]
3. bash — git push origin main [blocked]
```

Four parts are involved:

| Part | What it does |
|---|---|
| Claude Code | Takes your task and shows the report |
| oGentCo | Starts OpenCode, checks each step and writes the report |
| OpenCode | Does the work: reads files, runs commands, changes files |
| The model | Decides what OpenCode does next; it runs on your computer or at a cloud provider |

## What you need

- Linux, or Windows with WSL. macOS is not supported.
- [Node.js](https://nodejs.org) 22 or newer.
- [Claude Code](https://code.claude.com).
- OpenCode, connected to a model. Steps 1 and 2 below explain how to set this up.
- [ripgrep](https://github.com/BurntSushi/ripgrep), the program `rg`, which OpenCode needs to search files. On Ubuntu and Debian, `sudo apt install ripgrep` installs it. If it is missing, OpenCode tries to download it from GitHub.

## Set-up

Follow the steps in order. OpenCode must work on its own before oGentCo can use it.

### Step 1. Install OpenCode

```bash
npm install -g opencode-ai
```

```bash
opencode --version
```

The second command should print a version number. This release of oGentCo was tested with OpenCode 1.19.6.

OpenCode also needs its plugin package, because oGentCo checks each step through an OpenCode plugin. Install the package now:

```bash
npm install --prefix ~/.config/opencode @opencode-ai/plugin
```

Without this command, OpenCode downloads the package from the npm registry when it is first used. On a slow or offline connection, the download can take longer than the 45 seconds that oGentCo allows OpenCode to start, and oGentCo then stops the task.

### Step 2. Connect OpenCode to a model

Choose a local model, a cloud model, or both.

| | Local model | Cloud model |
|---|---|---|
| Where the model runs | On your computer or another computer in your network | At a provider such as OpenRouter, Anthropic or OpenAI |
| Cost | None per use | The provider charges for each use |
| Where your files go | To your own model server | To the provider |
| How you start a task | `/oGentCo <task>` | `/oGentCo --cloud <task>` |

#### Option A: a local model

1. **Start a model server.** Any server with an OpenAI-compatible interface works, for example Ollama, LM Studio, llama.cpp or vLLM. Choose a model that supports *tool calling*, which is the ability to ask for a file to be read or a command to be run. Without it, OpenCode cannot work.

2. **Tell OpenCode where the server is.** Create the file `~/.config/opencode/opencode.jsonc` with the following content, and replace the address and the model name (in both places) with your own:

   ```json
   {
     "model": "local/your-model-name",
     "provider": {
       "local": {
         "npm": "@ai-sdk/openai-compatible",
         "options": { "baseURL": "http://127.0.0.1:11434/v1" },
         "models": {
           "your-model-name": { "limit": { "context": 32768, "output": 8192 } }
         }
       }
     }
   }
   ```

   The usual addresses on the same computer are:

   | Server | Address |
   |---|---|
   | Ollama | `http://127.0.0.1:11434/v1` |
   | LM Studio | `http://127.0.0.1:1234/v1` |
   | llama.cpp | `http://127.0.0.1:8080/v1` |
   | vLLM | `http://127.0.0.1:8000/v1` |

   `context` is the number of tokens the model accepts at once, and `output` is the longest answer. An agent sends long messages, so use a context of at least 32,000 tokens and set the same size in the model server.

   Keep the name `local`, because oGentCo looks for it. The address must begin with `http://`, because oGentCo treats every `https://` address as a cloud service.

3. **Check that OpenCode works on its own:**

   ```bash
   opencode run "Reply with OK"
   ```

   The first start is slower than later ones. Continue only when the model answers.

#### Option B: a cloud model

1. **Get an API key** from a provider, for example OpenRouter, Anthropic or OpenAI.

2. **Give the key to OpenCode.** This command asks for the provider and the key, and stores the key in `~/.local/share/opencode/auth.json`:

   ```bash
   opencode auth login
   ```

3. **Find the exact name of the model.** This command lists the models of one provider, in the form `provider/model`:

   ```bash
   opencode models openrouter
   ```

4. **Check that OpenCode works on its own,** with your provider and model name in place of these:

   ```bash
   opencode run -m openrouter/anthropic/claude-opus-5 "Reply with OK"
   ```

   The first start is slower than later ones. Continue only when the model answers.

5. **Tell oGentCo which cloud model to use.** Add two lines to the file `~/.bashrc`. The first holds the provider, and the second holds the rest of the name from the previous step:

   ```bash
   export OGENTCO_CLOUD_PROVIDER=openrouter
   export OGENTCO_CLOUD_MODEL=anthropic/claude-opus-5
   ```

   Then open a new terminal, and start Claude Code from that terminal.

oGentCo uses the cloud model only when you add `--cloud` to a task.

### Step 3. Install oGentCo

```bash
git clone https://github.com/alexs42/oGentCo-releaseVer.git ~/oGentCo
```

```bash
bash ~/oGentCo/install.sh --all
```

The installer copies oGentCo into `~/.claude`, the settings folder of Claude Code. It adds the `/oGentCo` command, a subagent that lets Claude delegate tasks itself, and the program that runs OpenCode.

### Step 4. Check the installation

For a local model:

```bash
node ~/.claude/skills/ogentco-runtime/scripts/ogentco.mjs status
```

For a cloud model:

```bash
node ~/.claude/skills/ogentco-runtime/scripts/ogentco.mjs status --cloud
```

The first line of the answer should end with `ready`.

### Step 5. Give OpenCode a first task

Start a new Claude Code session in any project folder and type:

```
/oGentCo List the files in this folder and say what each one is for.
```

Add `--cloud` after `/oGentCo` if you use a cloud model.

## Decide what OpenCode may do

Every task runs in one of four modes:

| Mode | OpenCode can read files | OpenCode can run commands | OpenCode can change files |
|---|---|---|---|
| `read` | yes | no | no |
| `investigate` | yes | only harmless ones, such as `ls`, `grep`, `git log` and test runs | no |
| `implement` | yes | yes, except destructive ones, such as `sudo` and `git push`, and commands that write outside the project | only inside the project folder |
| `full` | yes | yes, except commands that touch protected files | yes, except protected files |

You can name the mode yourself:

```
/oGentCo --mode implement Add a function that converts temperatures from Celsius to Fahrenheit, with tests.
```

If you do not name a mode, a task that asks for a change runs in `implement`, and any other task runs in `investigate`. `full` is used only when you name it.

### Protected files

OpenCode cannot change the following files in any mode, neither with its editing tools nor with shell commands such as `cp`, `mv`, `sed -i` or `>`:

- `CLAUDE.md`, the instruction file of Claude Code
- everything in the `.git` folder
- files that usually hold passwords or keys: `.env`, `*.pem`, `*.key`, and `auth.json` or `credentials.json` in a hidden folder or in your home folder

OpenCode also cannot read the files that hold passwords or keys, and oGentCo removes them from search results. For the same reason it blocks a few ordinary commands in every mode: `cd`, `grep -r`, and `cat` with a wildcard such as `*.md`. The model then uses OpenCode's own search tools.

Earlier versions in the Git history are covered as well. `git show HEAD:<file>` is blocked for all files listed above. oGentCo also removes the parts that belong to files with passwords or keys from the output of `git diff`, `git show` and `git log -p`.

To protect more files, create the file `~/.config/ogentco/policy.json`:

```json
{
  "protected_files": ["AGENTS.md", "notes_*.md"],
  "protected_dirs": ["migrations"],
  "unreadable_files": ["confidential.md"]
}
```

- `protected_files` and `protected_dirs` list files and folders that OpenCode must not change.
- `unreadable_files` lists files that OpenCode must neither read nor change. They are treated in the same way as files that hold passwords or keys.
- Write names only, without a path. `*` stands for any characters.

If the file contains a mistake, oGentCo refuses to start any task until the mistake is corrected.

### Limits of this protection

oGentCo checks the text of each command. It does not isolate OpenCode from your computer.

- A script that OpenCode runs, including a test, can do anything that you can do. The checks prevent accidents. They do not stop a model that deliberately works around them.
- A file name that appears only while a command runs is not recognized. Examples are `find -exec`, `xargs`, shell variables, and Git output that is passed on to another command.
- In `full` mode, commands are checked only for changes to protected files and for reading files that hold passwords or keys.
- For a local model, oGentCo removes passwords and keys from the environment that OpenCode receives. A command can still find them if they are stored in files such as `~/.bashrc`.

Do not use `implement` or `full` for tasks that involve text from strangers, such as downloaded web pages, because such text can contain instructions to the model. If you need real isolation, run everything in a container or a virtual machine.

## Commands

| Command | What it does |
|---|---|
| `/oGentCo <task>` | Runs a task and shows the report |
| `/oGentCo status` | Checks the installation and the local model |
| `/oGentCo list` | Lists recent tasks with their identifiers |
| `/oGentCo result <id>` | Shows the report of an earlier task |
| `/oGentCo resume <id> <task>` | Continues an earlier task with new instructions |

These options go between `/oGentCo` and the task:

| Option | Meaning |
|---|---|
| `--mode <mode>` | `read`, `investigate`, `implement` or `full` |
| `--cloud` | Use the cloud model |
| `--cwd <folder>` | Work in another folder than the current one |
| `--attach <file>` | Give OpenCode a file together with the task; images need a model that accepts images |
| `--detach` | Do not wait for the result; fetch it later with `result` |
| `--timeout <seconds>` | Stop the task after this time; the default is 3600 |
| `--model <provider>/<model>` | Use another model from `opencode.jsonc` for this task |

A task that takes longer than nine minutes continues in the background. The answer then ends with `STATUS=running` and the identifier of the task, and `/oGentCo result <id>` shows the report later.

You can also use oGentCo without Claude Code:

```bash
node ~/.claude/skills/ogentco-runtime/scripts/ogentco.mjs run --mode investigate --cwd ~/my-project --task "Summarize this project."
```

## If something goes wrong

| What you see | What to do |
|---|---|
| Claude Code does not know `/oGentCo` | Run `install.sh` with `--all`, then start a new Claude Code session. |
| `launcher not found` | OpenCode is not installed, or not on your `PATH`. Repeat step 1. |
| `unreachable` in the status | The model server is not running, or the address in `opencode.jsonc` is wrong. Test it with `opencode run "Reply with OK"`. |
| `no 'local' provider` in the status | `opencode.jsonc` has no entry named `local`. Repeat step 2, option A. For a cloud-only set-up, use `status --cloud`. |
| `opencode ?` in the status, where a version number should be | OpenCode did not report its version within 20 seconds, usually because the computer was busy. This is harmless: tasks are not affected. |
| OpenCode's file search fails | ripgrep is missing and could not be downloaded. Install it as described under "What you need". |
| OpenCode answers but never reads a file or runs a command | The model or the server does not support tool calling. vLLM, for example, needs the option `--enable-auto-tool-choice` and a matching `--tool-call-parser`. |
| The report says `terminated` | The model repeated the same forbidden step five times. Use a mode that allows the step, or change the task. |
| The report says `error` | Read the reason in the first line of the report. Common causes are a wrong key, a wrong model name and an answer that was too long. |
| `the guard plugin did not attest within 45 s` | OpenCode was not ready in time, so oGentCo stopped it before anything ran unchecked. The usual cause is that OpenCode was still downloading its plugin package. Install the package with the `npm install` command in step 1 and try again; running `opencode run "Reply with OK"` does not always complete this installation. If OpenCode always starts slowly, set `OGENTCO_GUARD_GRACE` to a larger number of seconds. |
| `session export failed` with `no result within 45 s` | The task may have finished, and the files it changed are kept. After each task, oGentCo asks OpenCode for the record of the session, in order to verify which model answered. This took too long, so the task is reported as an `error`. Set `OGENTCO_EXPORT_TIMEOUT` to a larger number of seconds. |
| The report says `runner_error` for another reason | OpenCode could not start, or a different provider answered than the one you asked for. |
| A message about the policy file | `policy.json` contains a mistake. The message names it. |

oGentCo keeps a complete record of every task under `~/.cache/ogentco/runs/`, in one folder per task. `report.md` holds the report, `policy.jsonl` lists every allowed and blocked step, and `stderr.log` contains the error messages of OpenCode. `trace.jsonl` and `session.json` are OpenCode's own logs. They can contain the contents of your files, so do not share them without checking.

## Settings

All settings are optional. They are environment variables, set in the same way as in step 2, option B.

| Variable | Default | Meaning |
|---|---|---|
| `OGENTCO_PROVIDER` | `local` | Name of the local model's entry in `opencode.jsonc` |
| `OGENTCO_CLOUD_PROVIDER` | `openrouter` | Provider for `--cloud` |
| `OGENTCO_CLOUD_MODEL` | `anthropic/claude-opus-5` | Model for `--cloud` |
| `OGENTCO_KEEP_ENV` | none | Names of password-like variables that a local task may see, separated by commas; needed only if your model server requires a key from a variable |
| `OGENTCO_POLICY_FILE` | `~/.config/ogentco/policy.json` | Location of the policy file |
| `OGENTCO_RUNS_DIR` | `~/.cache/ogentco/runs` | Where the records are kept |
| `OGENTCO_LAUNCHER` | `~/.local/bin/opencode`, then `opencode` on the `PATH` | The OpenCode program to start |
| `OGENTCO_GUARD_GRACE` | `45` | Seconds that OpenCode has to start before oGentCo stops it |
| `OGENTCO_EXPORT_TIMEOUT` | `45` | Seconds that OpenCode has to hand over the record of a finished session; oGentCo tries twice |

## For developers

- `skill/ogentco-runtime/` contains the program. `scripts/ogentco.mjs` starts and supervises OpenCode, `scripts/ogentco-policy.mjs` decides which steps are allowed, and `plugin/ogentco-guard.js` connects that decision to OpenCode. `SKILL.md` describes the exact rules.
- `claude/` contains the `/oGentCo` command and the subagent.
- `tests/` contains the tests. They need Python with `pytest`, but neither a model nor a network:

  ```bash
  cd tests && python3 -m pytest -m unit
  ```

[piGent](https://github.com/alexs42/piGent-releaseVer) is the same tool for the pi agent.

## How this was built

Author: Aleksandar Stanic-Kostic, MD, PhD.

Tools: piGent and its companion oGentCo were developed with a custom multi-harness, multi-agent configuration, designed and directed by the author, with extensive use of premade custom Claude Skills. Claude Code (Claude Fable 5, Claude Opus 5.5 with extra-high reasoning, and Claude Opus 5.6) was used for planning, implementation, testing and documentation. Codex CLI agents (GPT-6 Astra and GPT-6.3 Astra, both with extra-high reasoning) independently reviewed the plans and the code, and contributed fixes and tests.

## Licence

[MIT](LICENSE). Copyright (c) 2026 Aleksandar Stanic-Kostic.

OpenCode is a separate project with its own licence, also MIT. oGentCo is not affiliated with OpenCode or Anthropic.
