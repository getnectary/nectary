# Install

Every way to put Nectary on a machine, what it writes and where, how to take it out, and how to move to a newer one. A machine may be a
queen, which sends work; a worker, which runs jobs; the node, which hands them on; or more than one of these.

## What it needs

- **macOS or Linux.** Nobody has tried Windows: see [below](#windows).
- **Node 24 or newer**, for everything but the node's container. The line of a page brings a Node of its own when the machine
  has none, and so does the public line.
- **Docker**, on a worker, for jobs in a container. Without it a worker can only run jobs directly on the machine
  (`--host`). On the machine of the node, Docker is one way to run it and not the only one.
- **An agent CLI** (Claude Code, Codex, Kimi, Gemini CLI, OpenCode or Qwen Code: [The agent CLIs](agent-clis.md)), installed and logged in, on a worker that is to lend one.

A queen needs nothing else.

## The line of a page

This is the usual way for every machine but the node's. The page of the node gives the line for a queen, and the
queen gives the line for a worker, with `nectary invite worker` ([Several machines](office.md)). It looks like this:

```sh
sh -c 's=$(curl -sSfk --pinnedpubkey "<the keys of the node>" "$0") && [ "$(printf "%s\n" "$s" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)" = "${0##*/}" ] || { echo "nectary: the node did not give the script this line names: nothing was run" >&2; exit 1; }; printf "%s\n" "$s" | sh -s -- "$@"' https://<node>:7443/install/<the sum of the script> nectary2.<code>
```

It needs `curl`, `tar`, `sh` and `sha256sum` or `shasum`. What it does, in order:

1. It takes a script from the node, and runs it only if its SHA-256 is the one at the end of the address. When the node made its
   own certificate, `curl` also checks the node's keys before it takes a byte: the `-k` leaves out the authorities, not the check
   ([Which certificate a node uses](own-certificate.md)).
2. If the machine has no Node 24 or newer, it gets one from `nodejs.org`, some 55 MB, checks it against a SHA-256 that the
   script carries, and keeps it for Nectary alone. On Alpine it stops and asks for `apk add nodejs`.
3. It takes the program from the node and checks it against the sum in the script. The program is the one that whoever made the
   line runs: the node's, for the line of its page, and the queen's, for the line she gives a worker,
   which the node only carries. So nothing has to be published anywhere, and whoever gives the line says what is
   installed ([what a node can do when it goes bad](security.md#what-each-can-do-when-it-goes-bad)).
4. It writes the command `nectary`, and links it from `~/.local/bin` or `~/bin` if your terminal already looks for commands there.
   No file of your shell is touched. If neither is in your `PATH`, the command is `~/.nectary/bin/nectary`.
5. It runs `nectary join` with the code: the machine gets its key and is let in to the node.

A line is a secret until it is used, good for one machine and for an hour unless said otherwise. Run again with a new line, it
changes only what differs.

## The public line

For a machine that has `curl` and knows no node yet. It takes no invitation:

```sh
curl -fsSL https://<address>/install.sh | sh
curl -fsSL https://<address>/install.sh | sh -s -- connect <node> --for <queen> --auto
```

It does steps 2 to 4 of the line of a page, with the program from that address, over https and with the certificates that the
system trusts. Then it says what to run next, or runs `nectary` with the words after `--`. Run again, it brings the newer program,
if there is one. The script checks the program, but nothing checks the script: here you trust the address. To look first, take
`install.sh` and `SHA256SUMS` from there, read the one and compare its sum with the other.

**How a release is made.** From a clone, after `pnpm install`:

```sh
node scripts/release.mjs <version> --base https://<address>
```

It writes three files in `dist/release` (`--out` for another folder) and publishes nothing: `nectary-<version>.tar.gz`, the
program; `install.sh`, which has the address and the SHA-256 of that program in it; and `SHA256SUMS`. Put them at `<address>`, the
program first, so that no script names one that is not there yet. Leave the programs of older versions where they are.

## From npm

```sh
npm install -g @getnectary/cli      # Node 24 or newer
nectary --help
```

The same program, for a machine where you would rather not paste a line, and for the node without Docker. Then `nectary join <code>`
with the code at the end of a line, or `nectary node --listen <address>:7443` for a node.

## The Docker image

`ghcr.io/getnectary/nectary` is the node, and nothing else is needed on its machine:

```sh
docker run -d --name nectary --restart unless-stopped -p 7443:7443 -v nectary:/data ghcr.io/getnectary/nectary
```

All about it: [The node in a container](node-image.md). The same image with `try` after its name is a one-minute look at
everything in one container. It is not a way to run a worker: a worker starts containers of its own, on its machine.

## From a clone

```sh
pnpm install
node src/cli/nectary.ts --help      # runs from the source, with no build
```

For a machine that reaches no registry and cannot reach the node with `curl`: `sh scripts/pack.sh` writes `dist/nectary.tgz`. Take it
there, `tar xzf nectary.tgz`, and `./nectary/nectary` is the same command. It needs Node 24 or newer and nothing else.

## What is written where

Everything is under one folder, `~/.nectary`, made for its user alone. `NECTARY_HOME=<dir>` names another: a second node, worker and
queen on the same machine, with nothing in common with the first.

| where | what |
| --- | --- |
| `~/.nectary/bin/nectary`, `app/`, `runtime/` | The command, the program, and the Node that came with it. Only with the line of a page or the public line. |
| `~/.local/bin/nectary` or `~/bin/nectary` | A link to the command, when that folder is in your `PATH`. |
| `~/.nectary/queen-key/` | A queen: `queen.key`, the node and the accepted workers in `bridge.json`, and the journal of its jobs. |
| `<folder>/.nectary/` | The same for one folder, when it was set up with `--here`. It ignores itself for git. |
| `~/.nectary/queen/` | The queen's service: the address of its page, its log (`queen.log`), its socket. |
| `~/.nectary/worker/` | A worker: `worker.key`, `policy.json`, the flags it was started with in `worker.json`, the folders of its jobs and its cache in `work/`, its log (`worker.log`). |
| `~/.nectary/node/` | A node outside a container: its database `node.db`, who is let in (`admitted.json`), its flags (`node.json`), the key of its certificate (`tls.key`), the key of its page (`page.json`). |
| the volume at `/data` | The same, for a node in a container. |

Besides that folder:

- **Claude Code** gets an MCP server called `nectary`, for your user: [Jobs from an agent](mcp.md).
- **Docker, on a worker,** gets the images that the worker builds or pulls: `nectary-general`, `nectary-setup`, the images that jobs
  name, and a small `node:24-alpine` for the way out of a job's container.

The files that are keys (`queen.key`, `worker.key`, `tls.key`, `page.json`) are what to look after. Whoever reads `queen.key`
can send work to your workers as you.

## What runs, and when

- **The queen's service** is started by the first command that needs it and stays, with the terminal closed. It listens on a socket
  in `~/.nectary/queen` and has its page at `http://127.0.0.1:7077`, or the next free port ten further, kept from then on. When the
  program on disk changes, the next command replaces it. `nectary queen stop` ends it; the jobs it sent go on.
- **A worker** runs from `nectary worker start`, or from the line that lent the machine, until `nectary worker stop` or a restart of
  the machine. It does not come back alone after a restart: its owner says when the machine is lent. `nectary worker`, with no word
  after it, runs it in the terminal, which is what a unit of a service manager wants.
- **A node** runs for as long as its container or its terminal does. Restarting it is up to whoever runs it.

On a Linux machine that ends what a user leaves running at logout, the services are started through `systemd-run --user`, and the
command says once what keeps them up after you log out: `loginctl enable-linger`.

A service is not started from inside an agent's sandbox, where it would be held: there each `nectary jobs` command works by itself,
and `nectary worker start` asks for a terminal of your own. `NECTARY_QUEEN=off` asks for the same on purpose: no service, each
command by itself.

### Windows

Nobody has tried it. What the code does there: there is no service, since it rests on a socket that is a file. Each `nectary jobs`
command and the MCP bridge work by themselves, the queen has neither a page nor `nectary top`, and a worker runs only as `nectary worker` in a
terminal that stays open. The line of a page is a shell script, so it would need WSL or the npm package.

## Take it out

On a queen or a worker:

```sh
nectary worker stop                      # if it is a worker
nectary queen stop                      # if it is a queen
claude mcp remove nectary -s user       # if Claude Code had the tools
rm -rf ~/.nectary ~/.local/bin/nectary ~/bin/nectary
npm uninstall -g @getnectary/cli        # if it came from npm
```

Also the `.nectary` of each folder that had a queen's key of its own. On a worker, `docker image ls` shows the images it left:
`nectary-general`, `nectary-setup` and those its jobs named.

The node in a container: `docker rm -f nectary`, and `docker volume rm nectary` for everything it knew.

The others do not hear that a machine is gone. To take its key out: `nectary node block <key id>` on the machine of the node, and
for a worker, delete it from `"workers"` in the `bridge.json` of whoever sent it work.

Deleting `queen.key` or `worker.key` makes the machine a new one to everybody: it joins again with a new line.

## A newer version

There is no update command. Each piece is replaced where it is, and keeps its keys, its policy and its jobs.

- **The node, in a container:** take the container away and run the new image over the same volume. Jobs waiting or running are
  kept, and the machines connect again by themselves ([The node in a container](node-image.md#a-newer-version)). From npm: install
  the new version and start `nectary node` again.
- **A machine that got its program from the node:** paste a new line there, after the node is the newer one. It brings the node's
  program, and changes nothing else: the key stays, and so does what a worker lends.
- **A machine that got it by the public line:** the same line again; it needs nothing after `sh`.
- **A machine that got it from npm:** `npm install -g @getnectary/cli@latest`.
- **Then,** on a queen, nothing: the next command starts the service again with the new program. On a worker,
  `nectary worker start`: it starts again as it is now, at once or, if jobs run, when they end.

**What to expect between versions.** Keep the node, the queens and the workers of one node on the same version: that is what the
line of a page does by itself, and the only arrangement that has been used. The messages allow for a mixed one in small ways: a
peer ignores a field it does not know, a bridge sends a job with a context only to a worker that says it takes one, and a message of
a kind that a peer does not know is refused with `unsupported_version` and never guessed at. Nothing more is promised yet. If
something stops working after only one side was updated, update the other first.

**From a copy older than 0.1.0.** The messages, the files and the fields say `queen` and `worker` where they said `project` and `donor`, and a node, a
queen and a worker of the two versions do not understand each other: the older one is told to update. The keys stay, and nobody joins
again.

1. Collect the results you want and let the jobs that run end. A job of before cannot be taken up: each piece names it, once it starts,
   and leaves it out. Start it again.
2. Update the node and start it. Then each queen; close the sessions of Claude Code on her machine first, and open them after. Then each
   worker: `nectary worker start` ends the one that runs and starts it as it is now.
3. A line of `nectary invite` that nobody used yet is to be made again.

The first command moves the files: `~/.nectary/project` to `~/.nectary/queen-key`, `~/.nectary/donor` to `~/.nectary/worker`,
`project.key` and `donor.key` to `queen.key` and `worker.key`, and the fields in `policy.json`, `admitted.json` and `bridge.json`. Where both
names are there, the new one counts and the other is left alone, which is said. To go back to the older version, move them back by hand.
