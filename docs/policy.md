# The worker and its policy

A worker is a machine that runs jobs. The machine is lent, and the worker decides for it: what jobs may do there, and whose, is in one
file on that machine, its policy. Nobody but its owner can change it. Jobs come from a queen, the machine that sends work, through the
node, and each is checked against the policy after its signature, whatever the node said.

## Lend a machine

The usual way needs no file: on the queen's machine, `nectary invite worker` gives a line to paste on the machine that is to be a
worker ([Several machines](office.md#each-worker)). What it may do there goes at the end of that line, or after `nectary join <code>`:

| | |
| --- | --- |
| nothing | Command jobs, in Docker. |
| `--host` | Also directly on the machine, as you. Needed without Docker. |
| `--agent claude` | Also that agent CLI, with the login of the machine; `codex`, `kimi`, `gemini`, `opencode` and `qwen` too ([The agent CLIs](agent-clis.md)). Repeatable. Without an [image for it](agent-image.md) it needs `--host`. |
| `--any-command` | Those agents may run any command. Only Claude Code can be limited, so the others need it. |
| `--auto` | Every queen it works for gets what her jobs ask for: [below](#auto-for-people-you-trust). |
| `--egress <host>` | Any job may reach that host. Repeatable. |
| `--open-page` | Its page opens from other machines too, over HTTPS and behind a password: for a machine with no screen. |
| `--no-start` | Only writes the files. |

The line writes the policy, makes the worker's key, and starts the worker. A line of another queen adds her to the policy, and
what the others were lent stays as it was.

## The commands of a worker

```sh
nectary worker start             # lends the machine from now on, with the terminal closed
nectary worker stop              # lent to nobody, until the next start
nectary worker status            # how it is; --json for a program
nectary worker page              # opens its page: what it lends, what it runs, and the jobs that wait for a yes
nectary worker reset-password    # of its page for other machines, when it has one
nectary worker                   # runs it in this terminal: what a unit of a service manager wants
```

- A worker that was started does not come back by itself after the machine restarts. Its owner says when the machine is lent.
- `stop` ends the jobs that run. Each begins again, here or on another worker, if it has attempts left; else it ends `lost`.
- Its page is at `http://127.0.0.1:7078`, for a browser of that machine. With `--open-page` it is also at
  `https://<that machine>:7444`, behind a password that the first visit sets with a code; `nectary worker status` prints the code
  again. If nothing opens there, look at the firewall of that machine.
- `nectary worker start` inside an agent's sandbox is refused: start it from a terminal of your own.

### Flags

`nectary worker --help` lists them. Those given once are remembered in `~/.nectary/worker/worker.json`: edit that file to take one out.

| flag | default | |
| --- | --- | --- |
| `--node <url>` | from the line | The node to work through. |
| `--key <file>` | `worker.key` | The worker's key, made if missing. |
| `--policy <file>` | `policy.json` | What this worker takes, and from whom. |
| `--work <dir>` | `work` | Where jobs work, one folder each, and where the cache of inputs is. |
| `--claude <program>`, `--codex <program>`, `--kimi <program>`, `--gemini <program>`, `--opencode <program>`, `--qwen <program>` | the same word | The agent CLIs, by the command that starts each. |
| `--claude-env <file>`, `--codex-env <file>`, and so for each CLI | none | A file of `NAME=value` lines that the CLI gets, readable by its owner only: an API key, in place of the login of the machine. A file called `claude.env` in the worker's folder is used with nothing said. |
| `--claude-config-dir <dir>` | `~/.claude` | The Claude login to use. |
| `--claude-permission-mode <mode>` | `acceptEdits` | `acceptEdits`, `bypassPermissions`, `default` or `plan`, as Claude Code takes them. Nobody is there to answer a prompt. |
| `--page <address>` | `127.0.0.1:7078`, or the next free | Where its page is, on this machine only; `off` for none. |
| `--open-page <address>` | `off` | Its page for other machines: `0.0.0.0:7444`. |
| `--plain` | | A line for each event, in place of the live screen. |

Files whose place nobody said are in `~/.nectary/worker`.

## The policy

`~/.nectary/worker/policy.json`. The worker reads it again when it changes: no restart. An edit that is not good changes nothing; the
worker says which field is wrong and goes on with the policy it had.

What the line writes for a machine with eight cores and 16 GB, lent to one queen for commands in Docker:

```json
{
  "queens": {
    "ed25519:<the queen's key>": { "kinds": ["command"], "sandboxes": ["docker"] }
  },
  "adapters": [],
  "images": [],
  "resources": { "cpu": 4, "memory_mb": 8192, "arch": "amd64", "os": "linux" },
  "egress": [],
  "max_wall_s": 7200,
  "max_out_bytes": 209715200,
  "slots": 1,
  "keep_idle_ms": 1800000
}
```

Half the machine for a job, one job at a time, no network. The worker then builds its [general image](general-image.md) and puts
it in `images` by itself.

### Auto, for people you trust

`"auto": true`, at the top of the policy, or `--auto` on the line that lends the machine. Every queen this worker works for then gets
what her jobs ask for, and nobody edits the policy for a build that needs one more host:

- any public image, pinned by digest, and any setup, with nobody reading it first;
- any host;
- any command of her agents;
- a Docker of her jobs' own, which is [this machine in her hands](#a-job-with-a-docker-of-its-own).

It is for a machine among people who trust each other: a team and its own machines. For anybody else leave it out, and say for each
queen what she gets, in the fields below.

What stays yours with it on: which queens (`queens`), which kinds of job each may send and whether on `host` (`kinds` and
`sandboxes` of her entry), and what the machine has to give, which is all of [the whole machine](#for-the-whole-machine):
resources, slots, the longest a job may run, the images of its agents.

Taking it out puts every queen back to what her entry says.

### For each queen

`queens` has one entry for each queen this worker works for, by her key id. A job of any other queen is refused.

| field | default | |
| --- | --- | --- |
| `kinds` | required | `"command"`, `"agent"` or both. |
| `sandboxes` | required | `"docker"`, `"host"` or both. With both, a job that takes any goes to Docker. `host` runs her jobs directly on this machine, as you: only for a queen you trust that far. |
| `agent_tools` | none | What an agent working for her may run without asking, in the CLI's own rule syntax: `"Bash(npm test:*)"`. `"Bash"` alone is any command, which Codex and Kimi require. With none, an agent reads and writes files and runs no command. |
| `images` | absent | `"any"`: her command jobs may name any public image pinned by digest, and this worker pulls it. |
| `setups` | absent | The setups her jobs may bring: `"any"`, or a list of those you said yes to, each by the SHA-256 of its text, as `nectary allow` writes them. That of an agent job runs over the image with the agent's CLI and can change it, so for a queen you hold to some `agent_tools`, say yes to each and not to `"any"`. |
| `egress` | none | Hosts her jobs may reach, besides those every queen may. `"any"`, or a list. |
| `docker` | `false` | `true`: a job of hers in Docker that asks for it gets a Docker daemon of its own, to start containers with. It is this machine in her hands: [below](#a-job-with-a-docker-of-its-own). |

### For the whole machine

| field | default | |
| --- | --- | --- |
| `adapters` | `[]` | The agent CLIs this worker drives: `"claude"`, `"codex"`, `"kimi"`, `"gemini"`, `"opencode"`, `"qwen"`. |
| `resources.cpu`, `resources.memory_mb` | required | What one job gets, and the most it may ask for. |
| `resources.arch`, `resources.os` | told to nobody | `"amd64"` or `"arm64"`; `"linux"`, `"macos"` or `"windows"`. What you choose to tell of the machine, so that a job can ask for it. |
| `resources.gpu`, `resources.gpus` | none | `true`, or the cards lent, each `{"model": ..., "memory_mb": ...}`. A job that asks for a GPU gets the cards whole. With a list and more than one slot, `resources.share_gpus` must be `true`. |
| `slots` | required | Jobs that may run at once. Each gets `resources`: two slots lend twice as much. |
| `egress` | `[]` | Hosts any job may reach, or `"any"`. A job reaches a host only if it names it too. |
| `max_wall_s` | required | The longest a job may ask to run. The queens are told it, and a job that asks for more waits and is not sent here. |
| `max_out_bytes` | required | The most a job may ask to send back. Told and kept to in the same way. |
| `max_disk_bytes` | no limit | The most disk the folders of one job may take while it runs, inputs included. A job that passes it is stopped. |
| `keep_idle_ms` | required | The most the folder of an agent job is kept once its result is in, for a follow-up, whether the job ended `done` or `failed`. It goes sooner when its queen closes the job, or stops it while a turn runs, or when the policy no longer takes it. A job that never began, and a command job, keep nothing. It takes disk and no slot. `0`: none is kept, and the work of an agent that fails half way is lost but for `out/`. |
| `stay_awake` | `true` | While a job runs here the machine is kept from going to sleep by itself, with `systemd-inhibit` on Linux and `caffeinate` on a Mac, and sleeps as always once it ends. `false`: it may sleep, and the job stops with it. It does not wake a machine that sleeps when a job comes, and a lid that closes still sends a laptop to sleep. On Linux the system gives this to a worker started from its desktop or as a service of its user, and not to one started over SSH, which then says so. Not on Windows yet: set that one not to sleep. |
| `cache_bytes` | 10 GiB | The most that the cache of inputs keeps. Taken up at the next start. |
| `job_cache_bytes` | 20 GiB | The most that the folders jobs ask to find again (`needs.caches`) take together, in `kept/` of the worker's work folder. Past it, those used longest ago go. `0`: none is kept. A queen sees only her own. What a job writes there is counted when it ends, not while it runs. |
| `images` | `[]` | Images pinned by digest that a command job may name. One that names none runs in the first. |
| `image_notes` | none | What the first image carries, told to the queens. `nectary image build` writes it. |
| `general_image` | `true` | `false`: the worker does not build the general image when it starts. |
| `image_registries` | `["docker.io", "ghcr.io"]` | Where the images that jobs name may come from. |
| `max_image_bytes` | 10 GB | The most one such image may take. |
| `image_cache_bytes` | 30 GB | The most they may take together; past it the least used go. |
| `min_free_bytes` | 5 GB | A pull is not begun, and is stopped, with less than this free. |
| `max_pull_s` | 3600 | The longest a pull, or a setup, may take. |
| `agent_images` | none | For each agent CLI, the images pinned by digest that carry it: [An image for agent jobs](agent-image.md). |
| `relay_image` | a pinned `node:24-alpine` | The image of the small container that ties a job in Docker to the worker's proxy. |
| `docker_image` | a pinned `docker:29-dind` | The image of the Docker daemon that a job gets for itself, where a queen has `docker`. |
| `models`, `providers` | any model | Which models each agent CLI has: [The models of a worker](models.md). |
| `grants` | none | What you let single jobs have, by job id. `nectary allow --once` writes it; the oldest go by themselves. |

The images, their sizes and setups, in full: [The general image](general-image.md).

## When a job asks for more

A job that needs a host this worker does not open, an image it does not have, or a setup nobody said yes to, is not refused. It
waits, and its status tells the queen for what. The worker's owner is shown it, whole, and decides:

- **once**: that job alone. Nothing is wider after it.
- **always**: every job of that queen from now on. With an image, any public image she names; with a setup, that one and no other.

Neither is the default: a piece of research that goes out once is not a build that comes back every day. On the worker's page they are
two buttons. In a terminal of that machine:

```sh
nectary allow                              # the jobs that wait, whose they are, and what each asks
nectary allow <job>                        # one of them, with its setup whole
nectary allow <job> --once
nectary allow <job> --always
nectary allow <job> --always --any-setup   # any setup that queen brings: none is shown again
```

`<job>` is its id or the start of it, as the list shows it. `--always` writes the queen's `egress`, `images` or `setups` in the
policy; `--once` writes a `grant` for that job. The worker takes either up at once.

Only what a job asks beyond *hosts, an image or a setup* can be given this way. More CPU, another sandbox, an agent CLI: those are
an edit of the policy.

What saying yes to a setup means: that script runs as root in a container of this machine, with what Docker gives any container.
It is the same trust as building an image that somebody else wrote. The job itself never has it.

## What a job in Docker can and cannot do

Each job runs in a container of its own, made for it and removed after.

It has:

- its own folder, with the inputs and `out/`, as the working directory; a `HOME` and a `/tmp` of its own;
- the image, read-only, and `/var/tmp` in memory;
- the CPU and memory it asked for or, if it asked for none, what `resources` gives one job; no swap on top;
- the cards of the machine, all of them, if it asked for a GPU;
- for an agent job, the agent CLI and a way to its provider.

It does not have:

- root, or a way to become it: it runs as the user who started the worker, with no capabilities and no new privileges;
- anything else of your disk: no other folder is mounted, and a volume that the image declares is in memory;
- a network. With hosts that both the job and the policy name, it finds an HTTP proxy on its loopback, and nothing else: its
  container shares the loopback of a second one, also with no network, whose only tie is a pipe to the worker. The proxy lets
  through those hosts and no other. A tool that ignores `http_proxy` and `https_proxy` reaches nothing;
- more than 4096 processes;
- more time than `max_wall_s`, or more disk than `max_disk_bytes` if you set it.

What comes back is the regular files of `out/`; a link there is not followed. Inputs are fetched by the worker, outside the
container.

**Docker is not a wall.** All of that is what Docker gives, and Docker has had holes. A job that sets out to break it may. A job
with a GPU talks to the driver of the card. Lend a machine to people you know, and not the one that holds what you cannot lose.

**An agent's login.** An agent CLI with an API key in an env file runs in Docker with the key kept in the worker's process: the
container gets a token that works only while its run lasts. A login that has to go in whole, such as a Claude subscription token,
can be read by the job; the worker masks it in the output and refuses to send a result that holds it (`secret_in_output`), but an
agent that sets out to disguise it can still get it out. See [An image for agent jobs](agent-image.md).

## A job with a Docker of its own

Work that starts containers, as tests with a database do, needs a Docker to ask. With `"docker": true` for a queen, a job of
hers that says so gets one: a daemon in a container beside the job's, started for it and removed with it, with all it ran.

The job's own container stays as closed as any other. The daemon has the job's folders, the job's network and no other, and as
much CPU and memory as the job, again. It sees nothing of the Docker of this machine: not its containers, not its images. If the job
has the cards of the machine, the containers it starts may have them.

**But that container is privileged, and the job tells it what to run.** A job that sets out to leave it can. So `docker` is for
a queen you would also give `host`: it is off unless the policy says it, and what it gives over `host` is that the job still
brings its own image, and that what it leaves behind is removed.

For a queen you trust less, put the worker in a machine of its own: a virtual machine with Docker and this worker in it, and
nothing else that matters. What a job can then reach is that machine. The same holds for several queens who should not see each
other's work: one such machine for each.

## What a job on `host` can do

Whatever your user can. It runs directly on the machine, in a folder of its own and with an environment that holds only `PATH`,
`TMPDIR` and `HOME`, but nothing keeps it in that folder: it reads your files and uses your network. An agent on `host` runs with
your login of that CLI, and with the commands that `agent_tools` gives it.

It is off unless the policy says `"host"` for that queen. What it is for: a Mac that builds for Apple, a machine with no Docker,
an agent with a login that cannot go into a container. When a run ends, everything it started is ended with it.
