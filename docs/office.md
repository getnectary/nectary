# Several machines

One machine runs the node, one or more send work, and the others lend themselves. No file is edited or copied by hand:
each machine runs one line, and a person says yes to it. Everyone involved is trusted. Each one has Node 22.18 or newer and
`npm install -g @getnectary/cli`.

## The machine of the node

```sh
nectary node --listen <address>:7443          # the address of this machine on your network; flags are remembered
nectary node page                             # the address of its page: who asks to be let in, and a button for each
nectary node let-in <name>                    # the same from the terminal, by the name or the key of who asked
```

It makes its own certificate, and says its key in short when it starts and on its page: a machine that connects shows the
key it sees, for its owner to compare, once. Behind a proxy that has one:
`nectary node --public-url https://<name>`. Both, and what to do when the address changes, are in `own-certificate.md`.
The node must stay awake: on a Mac, `caffeinate -s nectary node`, with the power plugged in.

## Each machine that sends work

```sh
nectary connect <address> <name>      # asks to be let in, and waits for whoever runs the node to say yes
nectary accept <key> --name <name>    # later: sends work to a donor that asked for it, by the key that donor printed
```

`connect` makes a key for the machine, has the node let it in, and adds the tools to Claude Code (`--no-claude`: it does not).
One key serves every folder. With `--here` a folder has one of its own: for work that other donors are to do, or with other
permissions. On the machine of the node nobody is asked: whoever runs the node is the one who connects.

## Each machine that lends itself

```sh
nectary connect <address> <name> --for <queen>                    # commands, in Docker
nectary connect <address> <name> --for <queen> --host             # also directly on the machine: a Mac that builds for Apple, or no Docker
nectary connect <address> <name> --for <queen> --host --agent claude --any-command     # also Claude, with the login of that machine
```

`<queen>` is the key that `connect` printed on the machine that sends work, or its name. The donor asks to be let in to the
node, and then says there whom it works for. It gets no job until that queen runs `nectary accept` with the key the donor
printed: the node carries the word of each, and decides for neither. A donor works for the queens its owner named and no
other, and a queen sends work to the donors she accepted and no other.

A machine that reaches no registry: from a clone of the repository, `sh scripts/pack.sh` writes `dist/nectary.tgz`. Take it
there, `tar xzf nectary.tgz`, and `./nectary/nectary` is the same command.

`--egress github.com` lets jobs in Docker reach a host. Later starts: `nectary donor`.

A job that needs a host the donor does not open, or an image it does not have, waits, and its status says so. On the donor's
machine its owner sees what it asks and says for how long:

```sh
nectary allow                    # the jobs that wait for more than this machine gives, whose they are, and what they ask
nectary allow <job> --once       # that job alone: nothing is wider after it
nectary allow <job> --always     # every job of that queen from now on; with an image, any public image she names
nectary allow <job>              # with a setup (a script that installs what the image lacks): shows it whole; docs/general-image.md
```

Neither is the default: a piece of research that goes out once is not a build that comes back every day. The donor takes
the change up by itself.

## With nobody at the node: codes

`nectary invite queen <name>`, where the node runs, and `nectary invite donor <name>`, on a machine that sends work, each print
a line, `nectary join <code>`. Run on the machine it is for, it does by itself what a person says yes to above.

A code is a secret until it is used: whoever uses it first gets in. It is good for one machine and for an hour (`--valid 8h`; minutes,
hours or days, 30 days at most). One more machine is one more code.

- **Of `nectary invite queen`**: access to the node, and no more. Whoever has it sees no donor and no job of others.
- **Of `nectary invite donor`**: access to the node for one donor, and what makes that donor and whoever invited it known to each
  other: the donor learns whose jobs to take, and shows in return a proof that it had the code. The node cannot make that
  proof, so it cannot slip in a donor of its own. That is why the machine that sends work gives this code, not the node.
  A machine that came by it is told of before its first job: the job that finds it goes to the donors known before, or
  fails and is started again. `nectary invite donor --take-back <id>`, for a code that went astray: whoever uses it gets no job.

A donor that joined is used from then on, and the next `workers` or `start` says who is new. If a code was taken by somebody
else, the machine it was for is told that it was used: `nectary node block <key id>` takes that donor out.

Two machines that send work and three that lend themselves are six lines of `join`: nobody gets a donor from another.

If the node could not be asked, the code has no token: whoever runs the node lets in the key that `join` prints
(`nectary node let-in <key id>`, or its page), and whoever sends work takes it with `nectary accept <key id>`.

Which models a machine has, and several providers behind one agent CLI: `docs/models.md`.

A job goes to Docker unless it asks for `"sandbox":"host"` in its needs, or the donor offers only that.

## Running the node

```sh
nectary node page               # the address of its page, to open in a browser on that machine
nectary node show               # the same in the terminal
nectary invite queen <name>     # the line for one machine that sends work
nectary node let-in <key id>    # a donor; --project for one that sends work
nectary node block <key id>     # out at once: its sessions end and its jobs go to another
nectary node take-back <id>     # that invitation, not used yet, lets nobody in
```

The page shows which keys ask to come in, donors and queens (who sends work) with how each has behaved, the invitations
and who used each, and the open jobs. Started with `--invited-only`, the node refuses a key that brings no invitation
and does not list it, so strangers cannot fill that list. It decides who may connect to the node and nothing else: which
donors a queen uses is said on the queen's machine, and whom a donor works for is in its own policy.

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
