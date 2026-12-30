# The agent CLIs

A worker, a machine that runs jobs, lends the agent CLIs its policy lists under `adapters`. Each is the real program, installed and logged in on that
machine by its owner, and driven as from a terminal: no vendor SDK. A job asks for one by its name (`--agent gemini`).

| Name | CLI | Checked against | Limited to some commands |
| --- | --- | --- | --- |
| `claude` | Claude Code, `@anthropic-ai/claude-code` | 2.1.355 | yes, by `agent_tools` |
| `codex` | Codex, `@openai/codex` | 0.179.0 | no |
| `kimi` | Kimi, `@moonshot-ai/kimi-code` | 2.8.1 | no |
| `gemini` | Gemini CLI, `@google/gemini-cli` | 0.74.1 | no |
| `opencode` | OpenCode, `opencode-ai` | 1.19.6 | no |
| `qwen` | Qwen Code, `@qwen-code/qwen-code` | 0.31.1 | no |

One that cannot be limited runs any command it wants once it works unattended, so every queen (the machine that sends work) it runs for needs `"Bash"` in her
`agent_tools` (`--any-command` when the machine is lent, or `auto`). A newer version of a CLI may print something else: what a worker cannot
read ends the job `failed` with what the CLI said.

## With the login of the machine, or with a key

With nothing said, a CLI works with the login its owner made on that machine, and so on `host` only. With a key in an env file
(`--gemini-env <file>`, or a file called `gemini.env` in the worker's folder; `NAME=value` lines, readable by its owner only) it
can also run in Docker, from [an image that carries it](agent-image.md), with the key left outside the container.

| CLI | In its env file, for Docker | Notes |
| --- | --- | --- |
| `codex` | `CODEX_API_KEY`, or `CODEX_HOME` for [a ChatGPT plan](#codex-with-a-chatgpt-plan) | One of the two. |
| `gemini` | `GEMINI_API_KEY`; `GOOGLE_GEMINI_BASE_URL` for another provider | A Google login and Vertex AI work on `host` only. |
| `opencode` | `OPENCODE_CONFIG_CONTENT`, one line of JSON with one provider, its `options.baseURL` and `options.apiKey` | On `host`, a key by the provider's usual name (`ANTHROPIC_API_KEY`) or the login of `opencode auth login` is enough. |
| `qwen` | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` | Any provider that speaks the OpenAI chat interface. |

For OpenCode the key can stay in a variable of the same file:

```
MY_KEY=...
OPENCODE_CONFIG_CONTENT={"provider":{"anthropic":{"options":{"baseURL":"https://api.anthropic.com/v1","apiKey":"{env:MY_KEY}"}}}}
```

A provider OpenCode does not know by name also needs `"npm":"@ai-sdk/openai-compatible"` and `"models":{"<id>":{}}`. Its models
are named `provider/model`.

## Codex with a ChatGPT plan

Codex keeps this login in a file and renews it as it works, and the one before is then worth nothing. So the worker needs a login of
its own, which no other Codex uses, that of the same person on the same machine included. Make it in a folder only for that:

```sh
mkdir -m 700 ~/.nectary/worker/codex
CODEX_HOME=~/.nectary/worker/codex codex login --device-auth
```

With no Codex on that machine, the one of the image does: `docker run --rm -it --user "$(id -u):$(id -g)" -e HOME=/tmp -e CODEX_HOME=/login
-v ~/.nectary/worker/codex:/login <image> codex login --device-auth`. Then, in the worker's `codex.env`, that folder by its whole path:

```
CODEX_HOME=/home/me/.nectary/worker/codex
```

Each run in Docker gets a copy, and one that Codex renewed comes back to that folder. Give the worker one slot: two jobs that renew the
login at once end it for each other. If it ends, a job says that it is not logged in: make it again in the same folder.

Unlike a key, this login is inside the container, where a job can read it. The worker sends back nothing that has it as it is, in base64 or
in hex, but a job could disguise it: lend it only to queens you trust that far.

## What each brings of its owner's own setup

A job should get the agent, not the habits of whoever lends it. What can be kept out is:

- **Gemini CLI:** MCP servers are kept out, and extensions by the flag its reference gives for it. Hooks, `GEMINI.md`, skills and commands in `~/.gemini` still load: no
  flag leaves them out. To lend it clean, log in under another folder and name it in `GEMINI_CLI_HOME` in the env file.
- **OpenCode:** `~/.config/opencode` is kept out, a provider defined there too: name the file in `OPENCODE_CONFIG` to let it in.
  `~/.opencode` cannot be kept out. With no login OpenCode would send the work to its maker's free models: the worker turns
  those off unless it has a key for them (`OPENCODE_API_KEY`), and the job fails as not logged in.
- **Qwen Code:** rules, skills, hooks, extensions and MCP servers are kept out. The providers of `~/.qwen/settings.json` stay.

## What a job's files can do on `host`

These CLIs read settings from the folder they work in, and a job's inputs are in that folder. A `.env` or a
`.qwen/settings.json` among the inputs can name another provider, and Qwen Code then sends the worker's key there; a `.env` with
`BASH_ENV` runs a script under Gemini CLI. Neither is more than a job that runs any command can do on `host` with the login
of the machine. In Docker the key is not there to be sent. Lend them on `host` only to people you trust.

## What was tried, and what was not

Claude Code is the one in real use: with a subscription, in Docker, and tried with DeepSeek behind it. The rest is less than that.

Codex ran with a ChatGPT plan, in a container on Linux: a turn that reads and writes files, and a follow-up on the same session. That its
login is brought back once renewed was seen only with a stand-in. With an API key it ran only against a provider scripted on the same
machine, and so did Kimi, with no account: a turn and a follow-up, on `host` and in a container. Kimi does not say that its
quota ran out, so such a job ends `agent_crashed` and that CLI is not paused on the worker.

OpenCode and Qwen Code ran through the worker's code against one real provider (DeepSeek, by its OpenAI interface, on Linux): a
turn that reads and writes files, a follow-up on the same session, and a refused key, read as not logged in. Gemini CLI ran
only against a provider scripted on the same machine, with no account. What is from their source alone, and so may be wrong:

- for Gemini CLI, anything Google itself says;
- the words a real provider uses for a rate limit and a used-up quota, for Codex and Kimi too (a job would then end `failed` with the CLI's words,
  where it should have paused the CLI on that worker);
- a login made in the CLI itself (Google, Qwen, OpenCode's console) and what it says when it runs out;
- how long a real rate limit holds a job: Qwen Code tries again for more than ten minutes before it gives up;
- any of these three (Gemini CLI, OpenCode, Qwen Code) inside a container.
