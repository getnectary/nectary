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
