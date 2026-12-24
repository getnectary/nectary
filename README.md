# Nectary

Hand jobs from your coding agent, or from your terminal, to other machines you trust, and get the result back. A job is a
command in a container, or a task for an agent CLI (Claude Code, Codex, Kimi) on the machine that does it.

```console
$ nectary jobs start --file notes.txt -- sh -c 'wc -w < notes.txt > out/count.txt; echo counted; uname -sm'
aaea1f338cc7788acfe00659fdd75b98
$ nectary jobs wait aaea1f338cc7788acfe00659fdd75b98
[+0ms] leased: Taken by donor be8a0e9e8aa4 497ms ago; the work has not started yet.
[+2s] done: Done 21ms ago. Took 2.4s on the donor: 89ms fetching inputs, 2.3s running, 15ms collecting out/. …
$ nectary jobs result aaea1f338cc7788acfe00659fdd75b98
counted
Linux aarch64

Files:
  count.txt  2 bytes  f0b5c2c2211c
$ nectary jobs get aaea1f338cc7788acfe00659fdd75b98 count.txt
5
```

Files go in, what the job leaves in `out/` comes back. The job goes on while your laptop is closed, and at any moment you can
ask what it is doing, why, and since when.

**Early.** It is one person's project and has run on two machines. Nobody from outside has audited it. Read
[Who it is not for](#who-it-is-not-for) before you let anybody in.

## The pieces

```
 your agent or your terminal          the node                    a donor
 signs and seals each job     ──▶     keeps jobs and results ◀──  asks for work, runs it in Docker,
 checks what comes back       ◀──     cannot read them       ──▶  signs what it sends back
```

- **The node** is a program you run, on your machine or on a server. There is no service of ours and no account.
- **A donor** is a machine that lends itself, to the projects it names and within the limits it sets.
- **The queen** is whoever gives the work: your agent, through MCP, or you, with `nectary jobs`.

## The first job, on one machine

You need Node 22.18 or newer, and Docker running, on macOS or Linux.

```sh
npm install -g @getnectary/cli
nectary node                # the node. Leave it running
```

In another terminal:

```sh
nectary connect 127.0.0.1                    # you send work from here now, and Claude Code, if it is here, gets the tools
nectary connect 127.0.0.1 --for <key>        # the key that the line above printed. This machine is now a donor. Leave it running
nectary accept <key>                         # the key that the line above printed: your jobs go to that donor
```

On the machine of the node nobody has to let them in: whoever runs the node is you.

The first time, the donor builds the image that jobs run in: a download, some minutes, and 1.7 GB of disk. When it says
`connected to the node`, in a third terminal:

```sh
nectary jobs workers        # who is there and what they offer
nectary jobs start -- sh -c 'echo hello from $(uname -sm); date > out/when.txt'
nectary jobs wait <job>
nectary jobs result <job>
nectary jobs close <job>    # the node may forget it
nectary jobs open           # every job that waits or runs, and its last line
nectary jobs page           # the same in a browser, on this machine only: each job, its steps, output and files
```

On Node 22 some commands also print that SQLite is experimental. It is Node's own warning and changes nothing.

## A second machine

On one network, start the node on the address its machine has there:

```sh
nectary node --listen 192.168.1.5:7443
```

It makes its own certificate, and each code carries the key to know it by: there is no authority to set up and no file to
copy. Then one line for each machine, with Node, and Docker on those that lend themselves:

```sh
nectary connect 192.168.1.5 laptop                 # on the machine that sends work
nectary node let-in laptop                         # where the node runs, or a click on its page: nectary node page
nectary connect 192.168.1.5 linux --for laptop     # on the machine that is to work for it
nectary node let-in linux                          # where the node runs
nectary accept <key> --name linux                  # on the machine that sends work: the key the donor printed
```

Each machine asks, and a person says yes: whoever runs the node, to let it in; whoever sends work, to use a donor. The first
time, `connect` shows the key of the node, as SSH does with a machine it has not seen: compare it with what the node printed.

With nobody at the node to say yes: `nectary invite queen` there, and `nectary invite donor` where work is sent from, each
print a line, `nectary join <code>`, that does it all on the machine it is run on. Each is good once, for an hour. A machine you can reach by SSH only: `ssh -N -R 7070:127.0.0.1:7070 you@other-machine`
where the node runs, and the codes of a node on `127.0.0.1` are good there.

To send a job there and not to your own machine, ask for what only that one has:

```sh
nectary jobs start --needs '{"resources":{"arch":"amd64"}}' -- uname -sm
```

For something that stays: several machines and how to run the node ([docs/office.md](docs/office.md)), a node in a container
([docs/node-image.md](docs/node-image.md)), and which certificate it uses ([docs/own-certificate.md](docs/own-certificate.md)).

## From Claude Code, or any agent that speaks MCP

`nectary connect` adds the tools to Claude Code, and prints the line that starts them for any other agent. After that, ask for
it in your own words:

> Build this on the Linux machine with nectary, and bring me the binary.

The agent starts the job, follows it, and reads the result with the same calls as above. It decides what to do with what
comes back: nothing is applied to your project by itself.

Two recipes, with what to look out for: [a long build](docs/recipes/long-build.md) and
[a project's tests](docs/recipes/project-tests.md).

## Jobs for an agent

A donor can lend its agent CLI too, with the login it already has:

```sh
nectary join <code> --host --agent claude
nectary jobs start --agent claude --instructions task.md --file src --needs '{"sandbox":"host"}'
```

`--host` means what it says: that agent runs directly on the machine, as the user who started the donor. To keep it in a
container: [docs/agent-image.md](docs/agent-image.md). Which models a donor offers: [docs/models.md](docs/models.md).
What a login may be used for is between its owner and the provider.

## Who it is not for

**Strangers.** Let in only people and machines you know. Nectary is made for a few that trust each other.

**What a donor risks.** It runs what others send.
- A job in Docker sees its own folder and nothing else of your disk, with no capabilities, no network but the hosts that both
  the job and your policy name, and limits of CPU, memory and time. Docker is not a wall against someone who sets out to break it.
- A job on `host` can do whatever your user can. It is off unless you say `--host`.
- An agent reads text that other people wrote, and may follow it.

**What the node gives.** To be let in gives access to the node and nothing else. Who works for whom is between a donor and
whoever sends it work, each on its own machine, `connect --for` on one and `accept` on the other:
it says whom that machine works for, and the node has no part in it. So somebody who breaks into the node can lose or delay
jobs, but has no way to read one, to give one to your donors, or to put in a donor of their own. What to look after is the key
of whoever sends work, in `~/.nectary/project`: with it, one can run on your donors what their policies allow.

**What a project risks.** The donor reads all you send it, and can answer whatever it wants. Its signature says who did
the work, not that the work is good. Look at a result before you use it.

**What the node sees.** Not your instructions, commands, files, their names, output or results: they are sealed between
you and the donors you accepted. It does see who works for whom, when, how long, how big, which agent CLI, the image, resources and
hosts a job asks for, and how it ended. It can lose or delay a job; it cannot make one up or change one.

## Numbers

CPython 3.13.1 with PGO and LTO, in the `gcc` 14 image, started from a laptop:

| where | time |
|---|---|
| the laptop: a Mac, arm64, Docker with 11 cores and 8 GB | 1249 s |
| a donor: Linux, amd64, 20 cores | 425 s |

Two different machines, one run each. It says what a bigger machine nearby is worth, not how fast Nectary is. What Nectary itself
adds: an empty job took about a second from start to result on the same network.

## What nobody has tried

- Windows.
- More than a handful of machines on one node.
- A node reached through a tunnel service such as cloudflared or ngrok. SSH, as above, works.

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
