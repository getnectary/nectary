# Changes

What changes for whoever uses Nectary, newest first. The versions are those of the package `@getnectary/cli` and of the image
`ghcr.io/getnectary/nectary`; they follow [semantic versioning](https://semver.org), and before 1.0 a minor version may break
something, which is said here when it does.

Keep the node, the queens and the workers of one node on the same version. When two do not understand each other, the one that
asks is told to update, and says so.

## Unreleased

- An agent job may bring a setup (`needs.setup`), as a command job does: a script that installs what the image lacks, run once over the
  image that carries the agent's CLI. So may a job that asks for a GPU. The worker's owner says yes to it in the same way, and
  a queen of a worker on `auto`, or with `"setups": "any"`, needs no other yes. Node and worker must both be of this version.
- A job in Docker is told how many processors it may use: `nproc`, OpenMP and Python 3.13 count those and not all of the machine, and
  an agent reads it before its instructions.
- In a job with a GPU and a Docker of its own, the containers it starts may have the card: `docker run --gpus all`, or `devices` in a compose
  file. Only NVIDIA cards.
- Codex works in Docker with a ChatGPT plan too, by a login made for the worker ([how](docs/agent-clis.md#codex-with-a-chatgpt-plan)). Before,
  only with an API key.
- `workers` says, beside the most a job may ask for, what one that does not say gets: 1 hour, and 50 MiB of `out/`. The skills have an
  agent ask for both, and say how to take back a result that was too large.

## 0.1.0

The first public version. A **queen** is a machine that sends work, a **worker** one that runs it, and the **node** keeps jobs and
results and hands them on. What has been tried and what has not is in the [README](README.md#what-has-been-tried).

**Setting up**

- `nectary try`: a node, a queen and a worker in one place, to have a look. It ends with all it started and keeps nothing.
- A node is one command, with a page and a password. Every other machine joins by one pasted line, which names its script by its
  SHA-256 and runs it only if that is what the node gave. The line of a worker carries the program of the queen who invites it, so the
  node in between cannot hand out another.
- The image runs on amd64 and arm64. Without Docker: `npm install -g @getnectary/cli`, with Node 24 or newer.

**Sending jobs**

- A job is a command in a container, or a task for an agent CLI, with the files it needs. What it leaves in `out/` comes back.
- From Claude Code or another client of MCP, by the tools of `nectary bridge`; from a terminal, by `nectary jobs`.
- A queen's line gives Claude Code two skills, `nectary-agent` and `nectary-orchestrate`: how to prepare a job for an agent
  elsewhere, and how to split a task over several and take back their work. One you change is kept.
- In Claude Code 2.1.304 or later, in a terminal, a job that an agent waits for is a row of its own in `/tasks`, and the agent hears
  when it ends. Stopping the row does not stop the job.
- An agent job can be gone on with, `nectary jobs send`, also when it failed: its folder is kept on the worker until the job is
  closed or stopped, or for as long as the worker's policy says.
- A job may ask for cores and memory, a system and an architecture, an image, a setup that installs what the image lacks
  (`needs.setup`), folders to find again (`needs.caches`), and a Docker of its own (`needs.docker`), for tests that start their database
  with `docker compose up`.
- A job that no worker can take waits, and `status` says which worker, which limit and by how much.

**Lending a machine**

- A worker decides for its machine: which queens it works for, what they may run, which hosts a job may reach, and how much it gives.
  Docker by default, and `host` only if its owner says so. A job that asks for more waits until the owner lets it through.
- Among people who trust each other there is one switch, `--auto`: each queen it works for gets what her jobs ask for, with a Docker
  of their own too, which runs privileged.
- It can lend Claude Code, Codex, Kimi, Gemini CLI, OpenCode and Qwen Code. All but Claude Code run any command, so lending one takes
  `--any-command`. Claude Code is the only one in real use: [docs/agent-clis.md](docs/agent-clis.md) says what each needs and what is
  untried.
- A machine does not go to sleep by itself while a job runs on it. `"stay_awake": false` in its policy lets it.

**Seeing what goes on**

- The page of the node is the one panel: the jobs of every queen by what a node knows of them, the workers and what each is busy with,
  the queens, and who may connect. Queens and workers have a page of their own. All three are in English and in Spanish.
- `nectary top` shows a queen in her terminal, and `nectary worker top` a worker in its own: read what a job prints, stop it, invite a
  worker, say yes to a job that waits. In a pipe they say it once.

**Keeping it safe**

- A job is signed by its queen and a result by the worker that ran it. Instructions, commands, files, output and results are sealed
  between the two, so the node cannot read them. A setup is not sealed: no secret goes in one.
- There is no telemetry, and there has been no outside audit: [docs/security.md](docs/security.md).
