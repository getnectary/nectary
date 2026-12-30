<p align="center"><img src="docs/images/logo.svg" width="168" height="168" alt="The logo of Nectary: a bee in a cell of a hive"></p>

# Nectary

Hand the heavy work of your coding agent to machines you already have and trust, and get the result back: a command in a
container, or a task for another agent, with the login that machine already has. The whole check of your code runs there too,
tests that need `docker compose` included, so nobody runs it again on the laptop.

Files go in, what the job leaves in `out/` comes back. The job goes on while your laptop is closed, and at any moment you can
ask what it is doing, why, and since when.

**An early version.** So far it has run on two machines, and it has had no outside audit. Read
[Who it is not for](#who-it-is-not-for) before you let anybody in, and [what has been tried](#what-has-been-tried) before you count
on an agent that is not Claude Code.

## The pieces

```
 a queen                              the node                    a worker
 signs and seals each job     ──▶     keeps jobs and results ◀──  asks for work, runs it in Docker,
 checks what comes back       ◀──     cannot read them       ──▶  signs what it sends back
```

- **Queen:** the machine that sends work, where your agent (through MCP) or you (with `nectary jobs`) give the work. She is
  known by the key that signs her jobs.
- **Worker:** a machine that runs jobs. It decides for itself: it works for the queens its owner names, within the limits its owner
  sets.
- **Node:** the program between them, which you run on your machine or on a server. There is no service of ours and no account.

Each word, and the states a job goes through: [docs/concepts.md](docs/concepts.md).

## What has been tried

An agent can be on either side: as a queen it sends the work, as a worker it does it. Claude Code is the one in real use. The
others are written and tested, and most have not met a real account yet:

| | As a queen: it sends the work | As a worker: it runs the job |
|---|---|---|
| **Claude Code** | ✅ In real use | ✅ In real use, with a subscription, in Docker. Tried with DeepSeek behind it too |
| **Codex** | ❌ Not tried | 🟡 Tried with a ChatGPT plan, in Docker. With an API key, a simulated provider only |
| **OpenCode** | ❌ Not tried | 🟡 Tried with one real provider, DeepSeek, on `host` |
| **Qwen Code** | ❌ Not tried | 🟡 Tried with one real provider, DeepSeek, on `host` |
| **Kimi** | ❌ Not tried | ⚪ Simulated provider only, on `host` and in Docker |
| **Gemini CLI** | ❌ Not tried | ⚪ Simulated provider only, on `host` |
| No agent: a terminal, a command | ✅ In real use, with `nectary jobs` | ✅ In real use: builds and whole test suites |

- ✅ **In real use:** it does real work, with a real account.
- 🟡 **Tried:** a real provider answered. It read and wrote files and took a follow-up, and nobody has done real work
  with it since.
- ⚪ **Simulated:** the real CLI ran against a provider scripted on the same machine, with no account. It should work, and nobody
  has seen it do so with yours.
- ❌ **Not tried:** any agent that speaks MCP should do as a queen, since `nectary bridge` is a plain MCP server. Nobody has checked.

If you try one, [open an issue](https://github.com/getnectary/nectary/issues) and say how it went: this table changes with that. The
versions, and what is known to be missing in each: [docs/agent-clis.md](docs/agent-clis.md).

## Have a look: one minute

All of it in one container, with a job done. You need Docker.

```sh
docker run --rm -it -p 127.0.0.1:7077-7079:7077-7079 ghcr.io/getnectary/nectary try
```

It prints the addresses of three pages, and what to try next. Ctrl-C ends it and nothing is kept. It is for a look: there the jobs run
beside the node.

## Set it up: ten minutes

One command for the node, and one line pasted on each of the other machines. They may all be the same one. No file is edited, and
nothing has to be there but Docker for the node, and `curl` on the others: macOS or Linux.

### 1. The node

On a machine that stays awake and that the others can reach:

```sh
docker run -d --name nectary --restart unless-stopped -p 7443:7443 -v nectary:/data ghcr.io/getnectary/nectary
docker logs nectary      # the code that the first visit asks for
```

Open `https://<address of that machine>:7443`, or `https://localhost:7443` if there is one machine alone. The browser warns once, since
nobody but the node vouches for its certificate: go on. Give the code and set a password. From then on the node is run from there:
that page is the one panel of it all, with the jobs of every queen as far as the node knows them, the workers, the queens, and who
may connect.

![The page of the node: the jobs of two queens, two workers, and the buttons that add a queen or a worker](docs/images/node.png)

### 2. The queen: the machine you work on

On that page, **+ A queen** gives a line. Paste it in a terminal of the machine where you, or your agent, work. It puts
Nectary there, gives Claude Code the tools if it is there, and opens the queen's page: her workers, and each job with what it
prints. `nectary queen` opens it again, and `nectary top` says the same in the terminal.

### 3. A worker

On the queen's machine, make the line for the worker, with **+ A worker** on her page, `i` in `nectary top`, or:

```sh
nectary invite worker <name>
```

Paste it on the machine that is to run jobs. They run in Docker; if it has none, add `--host` at the end of the line, and they run
directly on that machine. Within seconds the queen's page shows it.

### 4. The first job

Ask your agent for it:

> Run the tests of this repository on the other machine, with nectary.

Or send it yourself, from a terminal:

```sh
nectary jobs start -- sh -c 'echo hello from $(uname -sm); date > out/when.txt'
nectary jobs wait <job>
nectary jobs result <job>
nectary jobs --help         # files, images, hosts, limits
```

Every word and flag of it: [docs/sending-jobs.md](docs/sending-jobs.md).

The queen's page shows it from start to end, and so does `nectary top`:

![nectary top in a terminal: two jobs that wait and say for what, one that runs, one that is done, and the two workers](docs/images/top.png)

It keeps itself up to date and takes keys: read what a job prints, stop it, invite a worker.

The first jobs run in a small image; a bigger one, with compilers, git and Python, is built on that machine meanwhile: some
minutes, and 1.7 GB of its disk.

### When a job asks for more

A worker gives a job no network and no image but its own, unless its owner says so. A job that needs more waits, and says for what. On
the worker, `nectary worker page` shows it to its owner, who lets through that job alone or all that come like it
([docs/policy.md](docs/policy.md#when-a-job-asks-for-more)):

![The page of a worker: two jobs wait for its owner to say yes, one to a host and one to a script that installs what it needs](docs/images/approve.png)

Among people who trust each other, one switch does away with the asking: `"auto": true` in a worker's policy, or `--auto` on
its line, and every queen it works for gets what her jobs ask for. It gives her that machine: read
[what it opens](docs/policy.md#auto-for-people-you-trust) first.

### What a job can ask for

In `--needs`, or `needs` from your agent ([all of them](docs/sending-jobs.md)):

- `egress`: the hosts it reaches, and no other.
- `image` and `setup`: its own environment, an image pinned by digest and a script that installs what it lacks.
- `caches`: folders it finds again as the last job left them, so that dependencies are downloaded once.
- `docker`: a Docker of its own, to start the containers its tests need, where the worker gives one.

A worker keeps its machine from going to sleep while a job runs on it, and lets it sleep after.

### And then

- `nectary worker start`, `stop` and `status` are for a worker. After a restart it waits for its owner to start it.
- The queen's page is on her own machine alone, at `http://127.0.0.1:7077`:

  ![The page of a queen: her two workers, her jobs, and what the one that runs last printed](docs/images/jobs.png)
- The pages are in English and in Spanish: they follow the browser, and a word at the top changes it.
- `nectary worker top` is the screen of a worker in its terminal: what runs there, what it lends, and the jobs that wait for a yes.
- With no Docker for the node: `npm install -g @getnectary/cli`, with Node 24 or newer, and
  `nectary node --listen <address>:7443`. `nectary try` works there too. Every way to install, what is written where, and how to
  take it out: [docs/install.md](docs/install.md).
- Every button has its command: `nectary --help`.
- Several machines, one with no screen, letting machines in by hand: [docs/office.md](docs/office.md). The node in a container, behind a
  proxy, a newer version: [docs/node-image.md](docs/node-image.md). Its certificate: [docs/own-certificate.md](docs/own-certificate.md).
- What a worker allows, field by field: [docs/policy.md](docs/policy.md).
- Something does not work: [docs/troubleshooting.md](docs/troubleshooting.md).

## From Claude Code, or any agent that speaks MCP

The line of a queen adds the tools to Claude Code, and prints the one that starts them for any other agent. Claude Code is the
one it has been used with ([what has been tried](#what-has-been-tried)). After that, ask for it in your own words:

> Build this on the Linux machine with nectary, and bring me the binary.

The agent starts the job, follows it, and reads the result with the same calls as above. It decides what to do with what
comes back: nothing is applied to your code by itself. The tools, one by one, and how to give them to another agent:
[docs/mcp.md](docs/mcp.md).

Two recipes, with what to look out for: [a long build](docs/recipes/long-build.md) and
[a repository's tests](docs/recipes/project-tests.md).

## Jobs for an agent

A worker can give its agent CLI too, with the login it already has: add `--agent claude` at the end of its line. It also takes
`codex`, `kimi`, `gemini`, `opencode` and `qwen`; see first [how far each has been tried](#what-has-been-tried). Then:

```sh
nectary jobs start --agent claude --instructions task.md --context AGENTS.md --file src
```

It works there as a subagent would here, on its own copy of the files, and what it leaves in `out/` comes back: a patch, say,
which you read and apply. Several at once, one for each piece of a task, while your machine does something else.

That agent loads no rules and no skills by itself: neither yours, which stay on your machine, nor those among the files. What it
is to work by goes in `--context`, or `context` from your own agent, which has to say it, if only that there is none:

- a file is a rule (`AGENTS.md`, `CLAUDE.md`), put whole before its instructions;
- a folder with a `SKILL.md` is a skill: it is told what it is for, and opens it when the work comes to it.

`status` says what a job brought. A file imported by another (`@other.md`) goes only if you name it, and there are no MCP servers
there. Pass only what you would follow yourself: the agent takes it as its own rules.

It runs in a container where the worker has an image that carries the CLI: [docs/agent-image.md](docs/agent-image.md). Without
one it needs `--needs '{"sandbox":"host"}'`, which means what it says: that agent runs directly on the machine, as the user who
started the worker. Which models a worker offers: [docs/models.md](docs/models.md).
What a login may be used for is between its owner and the provider.

## Documentation

[docs/README.md](docs/README.md) lists every page: concepts, install, sending work, a worker and what it allows, running a node, security,
trouble, questions and recipes.

## Who it is not for

**Strangers.** Let in only people and machines you know. Nectary is made for a few that trust each other.

**What a worker risks.** It runs what others send.
- A job in Docker sees its own folder and nothing else of your disk, with no capabilities, no network but the hosts that both
  the job and your policy name, and limits of CPU, memory and time. Docker is not a wall against someone who sets out to break it.
- A job on `host` can do whatever your user can. It is off unless its line says so.
- A job given a Docker of its own can too: the daemon that starts its containers is privileged. It is off unless your policy says
  `docker` for that queen, or `auto`, which gives it to every queen you work for, with any image, host and setup besides.
- An agent reads text that other people wrote, and may follow it.

**What the node gives.** To be let in gives access to the node and nothing else. Who works for whom is between a worker and
its queen: the line that joins them is made by her and pasted on the worker, and carries a secret that the node
never sees. So somebody who breaks into the node can lose or delay
jobs, but has no way to read one, to give one to your workers, or to put in a worker of their own. What to look after is the
queen's key, in `~/.nectary/queen-key`: with it, one can run on your workers what their policies allow.

That holds while a machine is set up, too, when its line comes from your own machine: the line names the program by its sum, the
program is the one your machine runs, and the node only carries it. The one line that is the node's own word is the one its page
gives, for a queen. So with a node that somebody else runs, install that first machine from npm and join with the
code alone: [docs/security.md](docs/security.md#what-each-can-do-when-it-goes-bad).

**What a queen risks.** The worker reads all you send it, and can answer whatever it wants. Its signature says who did
the work, not that the work is good. Look at a result before you use it.

**What the node sees.** Not your instructions, commands, files, their names, output or results: they are sealed between
you and the workers you accepted. It does see who works for whom, when, how long, how big, which agent CLI, the image, the setup,
resources and hosts a job asks for, and how it ended. It can lose or delay a job; it cannot make one up or change one.

All of this as a reference, with what each party can do when it goes bad: [docs/security.md](docs/security.md).

## Numbers

CPython 3.13.1 with PGO and LTO, in the `gcc` 14 image, started from a laptop:

| where | time |
|---|---|
| the laptop: a Mac, arm64, Docker with 11 cores and 8 GB | 1249 s |
| a worker: Linux, amd64, 20 cores | 425 s |

Two different machines, one run each. It says what a bigger machine nearby is worth, not how fast Nectary is. What Nectary itself
adds: an empty job took about a second from start to result on the same network.

## What nobody has tried

- Windows.
- More than a handful of machines on one node.
- A node reached through a tunnel service such as cloudflared or ngrok.
- Several different people on one node.
- A job's own Docker and `auto` beyond one Linux machine and one Mac: they are days old. Rootless Docker and Podman on the
  worker.
- Testcontainers beyond one Java project, which needed two settings by hand: `localhost` in `-Dhttp.nonProxyHosts`, and
  `TESTCONTAINERS_HOST_OVERRIDE=localhost`.
- An agent other than Claude Code as a queen.
- Kimi and Gemini CLI with a real account, Codex with an API key, and OpenCode and Qwen Code beyond one provider: what a provider
  says when a limit is hit is from their source or their documentation, for Codex too ([docs/agent-clis.md](docs/agent-clis.md)).
- The public line that installs with no node ([docs/install.md](docs/install.md#the-public-line)): it has no address yet.

There is no telemetry, so the only way to know that you use it, or where you got stuck, is that you say so: open an issue. For a
security hole, use "Report a vulnerability" in the Security tab, not an issue.

## Working on it

```sh
pnpm install
pnpm check                          # types and tests: no network, no real model, no account
node src/cli/nectary.ts --help      # runs from the source, with no build
```

[AGENTS.md](AGENTS.md) has the rules of the code, for people and for agents. `src/protocol/` is the contract.

## Licence

[Apache-2.0](LICENSE).
