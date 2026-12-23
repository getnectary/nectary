# Several machines

One machine runs the node and the project; the others lend themselves. No file is edited by hand. Everyone involved is
trusted. Each one has Node 22.18 or newer and `npm install -g @getnectary/cli`.

## The machine of the node

```sh
nectary init                                  # the project's key; prints the line that installs the tools in Claude Code
nectary node --public-url https://<address>   # listens on 127.0.0.1:7070; the flag is remembered
nectary invite                                # prints the line for one other machine
```

`<address>` is whatever brings HTTPS from outside to `127.0.0.1:7070`, such as a proxy; on one network, `own-certificate.md`. If it changes, start the node
with the new one, `invite` again, and on each machine `join` again and restart the donor; keys and policies stay.
The node must stay awake: on a Mac, `caffeinate -s nectary node`, with the power plugged in.

## Each machine that lends itself

```sh
nectary join <code>                             # commands, in Docker
nectary join <code> --host                      # also directly on the machine: a Mac that builds for Apple, or no Docker
nectary join <code> --host --agent claude --any-command     # also Claude, with the login of that machine
```

A machine that reaches no registry: from a clone of the repository, `sh scripts/pack.sh` writes `dist/nectary.tgz`. Take it
there, `tar xzf nectary.tgz`, and `./nectary/nectary` is the same command.

`--egress github.com` lets jobs in Docker reach a host. Later starts: `nectary donor`.

The code lets that machine in to the node, and it is a secret until it is used: whoever uses it first gets in. It is good
for one machine and for an hour (`nectary invite --valid 8h`; minutes, hours or days, 30 days at most). One more machine
is one more `nectary invite`. Then, back where `invite` was run:

```sh
nectary accept              # the project uses the machines that joined with its invitations
```

`accept` is what makes the project send them work, and the project's alone to say. It takes only machines that prove to
have held a code of this project, so a node that lies cannot slip one in. A code that `nectary node invite` or the page
made has no such proof: accept that machine by its key id, `nectary accept <key id>`, which `join` prints.

If the node does not run where `invite` is, the code has no token: whoever runs the node lets in the key that `join`
prints (`nectary node let-in <key id>`, or its page). Until then the donor says it is refused, and goes on asking.

Which models a machine has, and several providers behind one agent CLI: `docs/models.md`.

A job goes to Docker unless it asks for `"sandbox":"host"` in its needs, or the donor offers only that.

## Running the node

```sh
nectary node page               # the address of its page, to open in a browser on that machine
nectary node show               # the same in the terminal
nectary node let-in <key id>    # a donor; --project for a project
nectary node block <key id>     # out at once: its sessions end and its jobs go to another
nectary node invite <key id>    # the line one machine joins with, for that project
nectary node take-back <id>     # that invitation, not used yet, lets nobody in
```

The page shows which keys ask to come in, donors and projects with how each has behaved, the invitations and who used
each, and the open jobs. Started with `--invited-only`, the node refuses a key that brings no invitation and does not
list it, so strangers cannot fill that list. It decides who may connect to the node and nothing else: which donors a
project uses is still `nectary accept`, on the project's machine, and a donor's projects are in its own policy.

`--max-gb <n>` bounds the inputs and results of all projects together. The last quarter is for results. Past it a new
upload is refused until jobs are closed, and the node goes on with those it has.

In a container: `docs/node-image.md`.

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
