# Several machines

One machine runs the node, which hands jobs on. One or more are queens: a queen is the machine that sends work. The others are
workers: a worker is a machine that runs jobs, and it decides for itself what they may do there. No file is edited or copied by hand:
the node is one command, and each of the others runs one line. Everyone involved is trusted.

## The machine of the node

In Docker ([The node in a container](node-image.md)), or with Node 24 or newer and `npm install -g @getnectary/cli`:

```sh
nectary node --listen <address>:7443          # the address of this machine on your network; flags are remembered
```

It prints the address of its page and a code. The first visit asks for that code, sets the password of the page, and says at which
address the others reach the node. It makes its own certificate, so a browser warns once:
[own-certificate.md](own-certificate.md). Behind a proxy that has one: `nectary node --public-url https://<name>`. The node must
stay awake: on a Mac, `caffeinate -s nectary node`, with the power plugged in.

## Each queen

On the page of the node, **+ A queen** makes a line to paste on that machine, a Mac or Linux. It puts Nectary there (in
`~/.nectary`, with a Node of its own if there is none), connects it and gives Claude Code the tools. From then on `nectary top` shows
the queen in a terminal: the node, her workers, and the jobs that wait, run or ended. She has a page of the same, on her machine only:
the line opens it, and `nectary queen` opens it again, at `http://127.0.0.1:7077`. Behind both is one service, which the first command
that needs it starts; `nectary queen status` and `stop` are for it.

One key serves every folder. `nectary join <code> --here` gives a folder one of its own: for work that other workers are to do, or
with other permissions.

## Each worker

On the queen's machine, `nectary invite worker <name>` makes the line for it; `i` in `nectary top` does the same, and so does
**+ A worker** on her page, which also asks what it may run. It is made there and not at the node, because whom a worker works for is
between the two of them, and the node could otherwise put in a machine of its own. What the machine allows goes at the end of the line:

| | |
| --- | --- |
| nothing | commands, in Docker |
| `--host` | also directly on the machine: a Mac that builds for Apple, or no Docker |
| `--agent claude` | also Claude, with the login of that machine; `kimi`, `codex`, `gemini`, `opencode` and `qwen` too |
| `--any-command` | those agents may run any command |
| `--auto` | the queen gets what her jobs ask for, with nothing to write for each: any image, host and command, and a Docker of their own. For machines of people who trust each other |
| `--egress github.com` | any job may reach that host |
| `--open-page` | its page opens from other machines too, over https and behind a password: for one with no screen |

The worker starts by itself and goes on with the terminal closed. After a restart of the machine it does not come back alone: its
owner says when it is lent, with `nectary worker start`. `nectary worker status`, `stop` and `page` are for it; `nectary worker` alone
runs it in the terminal, which is what a unit of a service manager wants.

It works for the queens its owner named and no other, and a queen sends work to the workers she accepted and no other. What each may
do there is in `~/.nectary/donor/policy.json`, and its page shows it. Every field of it, and every flag of a worker:
[The worker and its policy](policy.md).

### When a job asks for more

A job that needs a host the worker does not open, or an image or a setup it does not have, waits, and its status says so. The page of
that worker, `http://127.0.0.1:7078` there, shows whose job it is and all that it asks, a setup whole, with two buttons:

- **Allow once**: that job alone. Nothing is wider after it.
- **Allow always**: every job of that queen from now on. With an image, any public image she names; with a setup, that one and no other.

Neither is the default: a piece of research that goes out once is not a build that comes back every day. The worker takes it up at once.
In a terminal:

```sh
nectary allow                    # the jobs that wait for more than this machine gives, whose they are, and what they ask
nectary allow <job> --once
nectary allow <job> --always
nectary allow <job>              # with a setup (a script that installs what the image lacks): shows it whole
```

With `--open-page` the page is also at `https://<that machine>:7444`. It has a password of its own, set on the first visit with a
code that the worker prints when it starts and `nectary worker status` prints again. `nectary worker reset-password` takes it away.
If nothing opens there, it is most likely the firewall of that machine.

## Those lines

A line is a secret until it is used: whoever runs it first gets in. It is good for one machine and for an hour (in a terminal,
`--valid 8h`; minutes, hours or days, 30 days at most). One more machine is one more line. Where Nectary is already,
`nectary join` and the code at the end of the line do the same.

- **For a queen** (also `nectary invite queen <name>`, where the node runs): access to the node, and no more. Whoever has it
  sees no worker and no job of others.
- **For a worker**: access to the node for one worker, and what makes that worker and whoever invited it known to each
  other: the worker learns whose jobs to take, and shows in return a proof that it had the code. The node cannot make that
  proof, so it cannot slip in a worker of its own.
  A machine that came by it is told of before its first job: the queen's page shows it, or else the job that finds it goes to the workers
  known before, or fails and is started again. For a line that went astray, `nectary invite worker --take-back <id>`, or
  **Take back** on the queen's page: whoever uses it gets no job.

If a line was run by somebody else first, the machine it was for is told that it was used: `nectary node block <key id>` takes that
worker out.

## With no line: ask, and be let in

For a machine that no line can be taken to. A person says yes at each end, and compares a key:

```sh
nectary connect <address> <name>                  # a queen: asks to be let in, and waits for whoever runs the node to say yes
nectary connect <address> <name> --for <queen>    # a worker; --host, --agent and the rest as above
nectary accept <key> --name <name>                # on the queen's machine: takes the worker that asked, by the key it printed
```

`<queen>` is the key that `connect` printed on the queen's machine, or her name. On the page of the node there is a button
to let in each one that asks; `nectary node let-in <name>` does the same. The worker gets no job until that queen runs
`nectary accept`: the node carries the word of each, and decides for neither.

A machine that reaches no registry nor the node by `curl`: from a clone of the repository, `sh scripts/pack.sh` writes
`dist/nectary.tgz`. Take it there, `tar xzf nectary.tgz`, and `./nectary/nectary` is the same command.

Which models a machine has, and several providers behind one agent CLI: [The models of a worker](models.md).

A job goes to Docker unless it asks for `"sandbox":"host"` in its needs, or the worker offers only that.

## Running the node

```sh
nectary node page               # an address of its page that lets one browser in, once
nectary node reset-password     # the password of that page is good no more: a new code sets the next
nectary node show               # the same in the terminal
nectary invite queen <name>     # the line for one queen
nectary node let-in <key id>    # a worker; --project for a queen
nectary node block <key id>     # out at once: its sessions end and its jobs go to another
nectary node take-back <id>     # that invitation, not used yet, lets nobody in
```

The page of the node is the one panel. It shows the jobs of every queen, by what a node knows of them; the workers and the queens,
with how each has behaved; and who may connect: the keys that ask to come in, the invitations and who used each. It links to no other
page: what a job says and prints only its queen can read, in a terminal of her machine with `nectary top`. Started with `--invited-only`, the node refuses a key that brings no invitation
and does not list it, so strangers cannot fill that list. It decides who may connect to the node and nothing else: which
workers a queen uses is said on the queen's machine, and whom a worker works for is in its own policy.

`--max-gb <n>` bounds the inputs and results of all queens together. The last quarter is for results. Past it a new
upload is refused until jobs are closed, and the node goes on with those it has.

In a container: [The node in a container](node-image.md).

The page is at the address of the node, over https, for whoever has its password. The first visit sets it, with a code that
the node prints when it starts. The browser warns once about the certificate: [own-certificate.md](own-certificate.md).

The commands above speak to the node by another door, on that machine only, ten ports over the node's (`--page <host:port>` for
another; `--page off` for no page at all, neither here nor there). A node on `127.0.0.1` that says no `--public-url` has its
page there and nowhere else. Its key is in `~/.nectary/node/page.json`: whoever reads that file runs the node. For a new
one, delete it and start the node again. Never put that port behind a proxy.

## Two nodes

`NECTARY_HOME` is where everything of one node, worker and queen is kept (`~/.nectary` if not given). Another one is
another node, with nothing in common:

```sh
export NECTARY_HOME=~/.nectary-b
nectary init --node http://127.0.0.1:7071
nectary node --listen 127.0.0.1:7071 --public-url https://<another address>
```

`init` there prints tools with another name, so that Claude Code has both. A machine that works for both runs a worker
for each, each with its `NECTARY_HOME`; neither knows what the other takes, so lower `resources` in their policies.
