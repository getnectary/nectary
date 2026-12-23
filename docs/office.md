# Several machines in an office

One machine runs the node and the queen; the others lend themselves. No file is edited by hand. Everyone involved is
trusted. `nectary` is `node <this repo>/src/cli/nectary.ts`, or the launcher of the package below.

## The machine of the node

```sh
nectary init                                  # the project's key; prints the line that installs the tools in Claude Code
nectary node --public-url https://<address>   # listens on 127.0.0.1:7070; the flag is remembered
nectary invite                                # prints the line for the other machines
```

`<address>` is whatever brings HTTPS from outside to `127.0.0.1:7070`: a tunnel or a proxy. If it changes, start the node
with the new one, `invite` again, and on each machine `join` again and restart the donor; keys and policies stay.
The node must stay awake: on a Mac, `caffeinate -s nectary node`, with the power plugged in.

## Each machine that lends itself

It needs Node 22.18 or newer. `sh scripts/pack.sh` writes `dist/nectary.tgz`; take it there, and:

```sh
tar xzf nectary.tgz
./nectary/nectary join <code>                             # commands, in Docker
./nectary/nectary join <code> --host                      # also directly on the machine: a Mac that builds for Apple, or no Docker
./nectary/nectary join <code> --host --agent claude --any-command     # also Claude, with the login of that machine
```

`--egress github.com` lets jobs in Docker reach a host. `join` prints a line to run on the machine of the node, once:
`nectary accept <key id>`. Until then the donor says it is refused, and goes on asking. Later starts: `nectary donor`.

Which models a machine has, and several providers behind one agent CLI: `docs/models.md`.

A job goes to Docker unless it asks for `"sandbox":"host"` in its needs, or the donor offers only that.

## Running the node

```sh
nectary node page               # the address of its page, to open in a browser on that machine
nectary node show               # the same in the terminal
nectary node let-in <key id>    # a donor; --project for a project
nectary node block <key id>     # out at once: its sessions end and its jobs go to another
```

The page shows which keys ask to come in, donors and projects with how each has behaved, the invitation of each project,
and the open jobs. It decides who may connect to the node and nothing else: which donors a project uses is still
`nectary accept`, on the project's machine, and a donor's projects are in its own policy.

It is on that machine only, ten ports over the node's (`--page <host:port>` for another, `--page off` for none). From
another machine:

```sh
ssh -L 7080:127.0.0.1:7080 <the machine of the node>      # and open there what nectary node page prints
```

Whoever has that address runs the node: it carries the token, kept in `~/.nectary/node/page.json`. For a new one, delete
that file and start the node again. Never put the page behind the proxy.

## Two nodes

`NECTARY_HOME` is where everything of one node, donor and project is kept (`~/.nectary` if not given). Another one is
another node, with nothing in common:

```sh
export NECTARY_HOME=~/.nectary-b
nectary init --node http://127.0.0.1:7071
nectary node --listen 127.0.0.1:7071 --public-url https://<another address>
```

`init` there prints tools with another name, so that Claude Code has both. A machine that lends itself to both runs a donor
for each, each with its `NECTARY_HOME`; neither knows what the other takes, so lower `resources` in their policies.
