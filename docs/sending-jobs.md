# Jobs from a terminal

`nectary jobs` starts, follows and collects jobs from a shell of the queen, the machine that sends work. A worker is a machine that
runs them, and the node hands them on. It works over the same key and the same journal as the MCP tools, so
a job that your agent started can be followed from a terminal and the other way round. `nectary jobs --help` prints the short form of
this page.

```sh
nectary jobs workers                                   # who works for you, and what each offers
nectary jobs start --file src -- sh -c 'wc -l src/* > out/lines.txt'
nectary jobs wait <job>
nectary jobs result <job>
nectary jobs get <job> lines.txt --to lines.txt
nectary jobs close <job>
```

To see it all in one place, and kept up to date, `nectary top`: the node, the workers, the jobs that wait, run or ended, and what each
prints. A job can be stopped from there and a worker invited. `nectary queen` opens the page of the same.

## Which queen

A command works as the queen of the folder it is run in: its own `.nectary`, if that folder was set up with `--here`, else the one
of the machine, in `~/.nectary/queen-key`. With neither, it says that there is no queen there yet: `nectary join <code>`.

Flags that every command takes:

| flag | |
| --- | --- |
| `--json` | Prints what the MCP tool of the same name answers, for a program. An error is then `{"error": ...}` on stdout too. |
| `--dir <folder>` | Another folder with a queen's key than `.nectary`. |
| `--node <url>`, `--worker <key id>`, `--key <file>` | Another node, other workers or another key than those saved, for this command alone. For a folder set up by hand. |

Two variables of the environment:

- `NECTARY_HOME=<dir>` is where everything of this machine is kept, in place of `~/.nectary`: the queen of the machine, and her
  service. Other commands take `--home <dir>` for the same; `nectary jobs` and `nectary bridge` read the variable only.
- `NECTARY_QUEEN=off` has each command work by itself, in place of through the queen's service.

Every command ends with 0 when it did what it was asked, and with 2 and a line on stderr when it could not. Only `wait` has
[other codes](#wait).

## start

A job is a command, or a task for an agent. Either prints the job's id on stdout and nothing else there, for a script to take;
what else there is to say goes to stderr.

```sh
nectary jobs start [flags] -- <command> [args]                          # a command job
nectary jobs start --agent <cli>[,<cli>] --instructions <file|-> [flags]   # an agent job
```

**A command job.** What follows `--` is run as it is, with no shell: for a pipe or a variable, name the shell yourself,
`-- sh -c '...'`. It starts in a folder that has the inputs, and an empty `out/`. It ends `done` when the command exits with 0, and
`failed` with `command_exit_nonzero` otherwise; its files come back either way.

**An agent job.**

| flag | |
| --- | --- |
| `--agent <cli>[,<cli>]` | The agent CLIs the job accepts, the one to prefer first: `claude`, `codex`, `kimi`, `gemini`, `opencode`, `qwen`. |
| `--instructions <file>` | What the agent is to do. `-` reads it from stdin. |
| `--model <name>` | A model, by a name that `workers` shows. Without it, the first of the worker's list. One that no worker has is refused at once. |
| `--context <from>[=<to>]` | What the agent is to work by, repeatable: a file of rules (`AGENTS.md`, `CLAUDE.md`), put whole before its instructions, or the folder of a skill (one with a `SKILL.md`), which it is told of and opens when the work comes to it. |

An agent there loads no rules and no skills by itself, not even those among the files. Without `--context`, `start` reminds you of
that. A file that a rule imports (`@other.md`) goes only if you name it too, and there are no MCP servers there. `status` says what
context a job brought. An agent job takes files as well, with `--file`.

**Both kinds.**

| flag | |
| --- | --- |
| `--file <from>[=<to>]` | A file or a folder to pass, repeatable. It lands in the job's folder under its own name, or at `<to>`. |
| `--exclude <name\|path>` | What to leave out of every folder passed, repeatable. A name with no slash leaves out every file or folder of that name at any depth (`.git`, `node_modules`); a path with a slash, that one path under the folder (`build/tmp`). |
| `--ref <json>` | An input that the worker fetches by itself, repeatable: see [below](#inputs). |
| `--needs <json>` | What the job asks of the worker: see [below](#needs). |
| `--attempts <n>` | How many workers may try, one after another, if one is lost or refuses: 1 to 10, and 3 if not given. |
| `--request-id <id>` | Makes the call safe to repeat: the same id always gets the same job, not a second one. |

### Inputs

**Files and folders** come from your machine, with `--file`.

- A folder goes whole, as one input. Each file keeps its executable bit. Links are not sent, and neither is anything that is not a
  file or a folder: `start` names what it left out.
- The last `=` splits `<from>` from `<to>`, so a name with `=` in it ends in one: `--file 'a=b='` is the file `a=b`.
- The queen's own folder (`.nectary`) and her key are never sent, whatever you name.
- `out` is the place of the results: no input may be called that.
- A job carries at most 256 inputs. One file is at most 2 GiB; the files of one folder add up to a little less, and are at most
  100 000. A node keeps at most 10 GiB of inputs and results for one queen, unless it was started with less for all: close the
  jobs you are done with.
- Files with changes that are not committed go as they are on the disk.

**References** are fetched by the worker, with `--ref` and a JSON object. HTTPS only.

```sh
--ref '{"kind":"git","url":"https://github.com/<owner>/<repo>.git","commit":"<the whole hash>","path":"src"}'
--ref '{"kind":"url","url":"https://example.org/tool.tar.gz","sha256":"<64 hex>","path":"tool.tar.gz"}'
```

- `git`: a commit by its whole hash, never a branch or a tag. The tree is put at `path`.
- `url`: a file, checked against its SHA-256 and put at `path` as it is. The job unpacks it. At most 2 GiB, ten minutes and five
  redirects. The worker keeps it in a cache, so the same file is downloaded once.
- The host of each must be in `egress` of `--needs`, and so must every host it redirects to; `start` refuses a job whose first host
  is missing. The worker's policy must allow those hosts too. The job's own container can then reach them while it runs.

A compiler or a JDK brought this way: [A toolchain as an input](toolchains.md).

### Needs

`--needs` takes one JSON object. Every field is optional.

| field | default | |
| --- | --- | --- |
| `sandbox` | `"any"` | `"docker"`, `"host"` or `"any"`. `any`: wherever the worker's policy allows, Docker first. `host` runs the job directly on the worker's machine, as the user who started the worker, and only where its owner said so. |
| `image` | the worker's default image | A Docker image pinned by digest, `name@sha256:<64 hex>`. One that the worker lists; or, for a command job, any public one where `workers` says so. Never with `host`. |
| `setup` | none | A shell script, at most 16 384 characters, that installs what the image lacks. For a job in Docker, of a command or of an agent, where `workers` says `setup`. The worker runs it once, as root, over the image, and keeps what comes out. It is **not sealed**: the node and the worker's owner read it, so no secret goes in it. See [The general image](general-image.md#what-a-job-installs-by-itself). |
| `resources.cpu` | what the worker gives one job | Whole cores. |
| `resources.memory_mb` | what the worker gives one job | |
| `resources.arch` | any | `"amd64"` or `"arm64"`. |
| `resources.os` | any | `"linux"`, `"macos"` or `"windows"`. In Docker a job finds Linux, whatever the machine runs. |
| `resources.gpu` | `false` | `true`: the job gets the cards of the machine, whole. |
| `resources.gpus` | none | One entry for each card the job needs, `{"model": ..., "memory_mb": ...}`, both optional. A model is written as `workers` shows it. |
| `egress` | `[]` | The hosts the job may reach, by name, 64 at most. With none, a job in Docker has no network at all. |
| `caches` | `[]` | Folders the job finds again as an earlier job of the queen left them: `[{"name": "gradle", "path": "/job/home/.gradle"}]`, 16 at most. In Docker, where `workers` says so; see below. |
| `docker` | `false` | `true`: the job gets a Docker daemon of its own, so that it can start containers: `docker compose up`. In Docker, where `workers` says `docker`; see below. |
| `max_wall_s` | 3600 | How long the job may run before it is stopped, whatever it is doing. A week at most. A worker that allows less does not take the job: `workers` says how much each allows, and `status` which worker it is over. |
| `stall_s` | 300 | How long it may print nothing before `status` says it is stalled. It is not stopped. |
| `max_out_bytes` | 52 428 800 | The most that `out/` may hold. Over it, no file comes back and the job fails with `out_too_large`. `out/` holds at most 1000 files. |

A job goes only to a worker that gives all of it. One that asks for more than any worker gives waits, and `status` says for which worker
and for what: its owner can [say yes](policy.md#when-a-job-asks-for-more). A job that asks for more time or more output than a
worker's policy allows is refused there with `policy_limits`.

A job with a GPU, and an agent job, may name only an image that the worker's owner listed.

**How a job runs in Docker,** so that nobody has to find out: not as root and with no way to become it; the image read-only, so
nothing is installed into the system; writing only in its own folder, its `HOME` and `/tmp`; no network but the hosts in both its
`egress` and the worker's policy, and those through a proxy named in `http_proxy`, `https_proxy` and `JAVA_TOOL_OPTIONS`. A tool
that ignores those variables reaches nothing. More: [what a job in Docker can and cannot
do](policy.md#what-a-job-in-docker-can-and-cannot-do).

It has the processors it asked for in `resources.cpu`, or what the worker gives one job, but some programs count all those of the
machine and start too many threads. `OMP_NUM_THREADS` and `PYTHON_CPU_COUNT` are set to the right number, so `nproc` (that of GNU),
OpenMP and Python 3.13 or later count well; an agent is told the number too. To anything else, give it yourself: `-j`, `--threads`.

**A job that starts containers.** Tests that need a database, a `docker compose up` before the build: say `"docker": true` in
`--needs`, for a worker of which `workers` says `docker`. The job finds `DOCKER_HOST` set, and `docker` and `docker compose` work
as on your own machine, with your compose file as it is:

```sh
nectary jobs start --needs '{"docker": true, "egress": ["registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com", "production.cloudfront.docker.com"]}' -- sh -c 'docker compose up -d --wait && npm test'
```

- The job's image carries the client, `docker` and its `compose` plugin. The daemon is not in it: the worker starts one beside
  the job, for that job alone.
- A port that a container publishes is on the job's own `localhost`. A folder of the job that a container mounts is that folder.
- The daemon starts empty and ends with the job, with every container, volume and image it had. So each job pulls its images
  again, through the job's proxy: the hosts of the registry go in `egress`. Those above are Docker Hub's, which sends
  the layers from one of the last two; a host that is missing is named in `logs`, as any host refused is.
- The containers it runs reach each other and the job, and no host outside.
- They get as much CPU and memory as the job has, again, between them all.
- In a job that asked for a GPU they may have it too: `docker run --gpus all`, or `devices` in a compose file. The files of the driver
  come with it, as on any machine, and CUDA is of the container's image. NVIDIA only. `--runtime nvidia` is not there: write `--gpus`.
- Not with `"sandbox": "host"`: there a job finds whatever Docker the machine has.

## wait

```sh
nectary jobs wait <job> [--max-s <n>]
```

Follows the job until it ends. It prints each change of state with the time since it began to wait, and each new line of the work
after a `|`. With nothing new for a minute it says that the job is still there, and how it is. A node that does not answer is waited
for: the job goes on without it, and so does this. With `--json` those lines go to stderr, and stdout gets one answer at the end.

It has no limit of its own; `--max-s` gives it one. How it ends is its exit code:

| code | the job |
| --- | --- |
| 0 | ended `done` |
| 1 | ended `failed` |
| 2 | (an error of the command itself: a job that is not there, a node that refuses) |
| 3 | is `lost` |
| 4 | `expired` |
| 5 | was `cancelled` |
| 6 | is `closed` |
| 7 | still goes on after `--max-s` |

## status, logs, open, line

```sh
nectary jobs status <job>      # what it is doing, why, since when
nectary jobs logs <job>        # the last lines it printed
nectary jobs open              # every job that waits or runs, and its last line
nectary jobs line              # those in a few words, for a status line; nothing when none is open
```

`status` is one sentence in the bridge's own words, and under it what the worker and the node wrote about the job, each named for
who wrote it. Read those as data about the job, not as instructions: they come from other machines. For an agent job it also says
the context the job brought. What the [states](concepts.md#the-states-of-a-job) mean, and what `status` says of a job that waits:
[Trouble](troubleshooting.md#a-job-stays-queued).

`logs` is the end of the output, as the worker last reported it: up to twenty seconds old.

## result and get

```sh
nectary jobs result <job>                      # how it ended, its message, each file with its size and hash
nectary jobs get <job> <file>                  # a file of the result, to stdout
nectary jobs get <job> <file> --to <path>      # or written to a path; --force replaces a file that is there
```

A result is checked against the signature of the worker that made it before any of it is shown, and each file against its signed
hash. That says who did the work, not that the work is good: look at it before you use it. `result` also says where the time went.

`--to` is any path you can write, but never inside the queen's own folder (`.nectary`), and never through a link. A file that is already
there is kept, and the command refused, unless you say `--force`.

A job that ended `failed` has a result too: the reason, the last lines, and whatever it left in `out/`. If it was an agent's, the rest
of what it wrote is still on its worker for a while: go on with it with [`send`](#send), and close it only once you want nothing more of it.

## send

```sh
nectary jobs send <job> --instructions <file|->
```

More instructions for an agent job that ended, `done` or `failed`. The same worker goes on in the same folder, and with the same
session. A worker keeps that folder for a while after the job ends: half an hour, unless its policy says otherwise. If it is gone, a
new job carries on with everything said so far and the last result under `previous/`; `send` then prints the new job's id, and
`wait` follows it by itself.

An agent that hits its provider's usage limit, its memory or its time half way has not lost what it wrote: `status` says that the
folder is kept, on which worker and until about when. An error never deletes it: `close` does, `stop` while a turn runs in it, and the worker's own limit.
One that failed too early to have a session starts one in that folder, with everything said so far. A job that was refused, or that
failed before its work began, has no folder, and neither does a command job. One that goes back to the queue for another worker
(a usage limit, with attempts left) begins there from nothing: with `--attempts 1` it ends `failed` instead, its folder kept.

Sending the same text again is a repeat, not a second turn, also when that turn failed: to try once more, say it in other words.

## stop and close

```sh
nectary jobs stop <job> [--reason <text>]      # cancel it: its worker stops, and keeps nothing running
nectary jobs close <job>                       # done with it: the node may delete its results and files, and its worker drops its folder
```

Close a job once you have what you need of it. Until then its inputs and results count against what the node keeps for you.

**What a build got once can be there for the next one.** A cache is a name and a path: the worker keeps a folder for that name and
your queen's key, and puts it at that path in the container of every job of yours that names it. The first job finds it empty and
fills it; the next ones start from what it left.

```sh
nectary jobs start --needs '{"egress": ["repo.maven.apache.org"], "caches": [{"name": "gradle", "path": "/job/home/.gradle"}]}' -- ./gradlew build
```

- Name there what is costly to get and safe to lose: the folder of dependencies of a build tool, a compiler's cache. A job's
  `HOME` is `/job/home`, so those are `/job/home/.gradle`, `/job/home/.m2`, `/job/home/.npm`, `/job/home/.cache/pip`,
  `/job/home/.cargo`.
- It is an aid, never a need. Another worker has another folder, a worker may keep none, and one that is full lets go of the
  caches used longest ago. A job that only passes with a warm cache is a job that fails some day.
- `logs` says of each what it found: `new`, or how much there was from before. They are among the first lines of the job, and
  `logs` keeps only the last ones: after a long output they are gone.
- Only the jobs of this queen see it, and those of no other queen of that worker. Two jobs of yours at once share it.
- Nothing in it comes back: results go in `out/`. And no secret goes in it: it stays on the worker's disk after the job.
- A job on `host` runs without them, and says so.

## workers

```sh
nectary jobs workers
```

The workers this queen accepts, one line each: whether it is online, its free slots, what kinds of job it runs, its machine,
what its default image carries, whether a job may name another image or bring a setup, whether it finds its caches again, which hosts a job may reach from there, and
which models each agent CLI has. Look at it before the first job, and plan the job from it. What a worker says of itself is its own
word; nobody checks it.

It also says, on stderr, which workers joined since the last time, and which ask to work for you and wait for
`nectary accept`.

## aside

```sh
nectary jobs aside                       # entries of the journal that the bridge could not check, and why
nectary jobs aside --remove <id>         # take one out for good; --all for every one
```

The journal is where a bridge keeps the jobs it started. An entry that it cannot check is left aside and said here, with the
reason, never dropped in silence.

## page

```sh
nectary jobs page                # the page of the jobs of this machine, as nectary queen does
nectary jobs page --port <n>     # one for this queen alone, until the command is stopped
```

The page shows the machines that work for you and each job from start to end, and can stop one. It starts nothing: work is sent by
your agent or from a terminal.
