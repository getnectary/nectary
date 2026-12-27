# Security

What Nectary defends, what it does not, and who can do what when one of the three goes bad: a queen, the machine that sends work; a worker, a machine that runs jobs; the node, which hands jobs
on between them. It is one person's work. Nobody
from outside has audited it, and nothing here says otherwise. Read it before you let anybody in.

To report a hole: [at the end](#report-a-vulnerability).

## The model in a few lines

- Nectary is made for a few people and machines that know each other. It does not make strangers safe to work with.
- The node is the piece you have to trust least. It gives access and carries sealed bytes, and nothing it says decides who works for
  whom.
- A worker has to trust the queens it names, as far as its policy lets their jobs go. A queen has to trust her workers with all she
  sends them.
- The limits of a job are those of Docker, and of the worker's policy. They are not a wall.

## Who holds which key

| who | holds | what it is for |
| --- | --- | --- |
| A queen | `project.key`, in `~/.nectary/project` or in a folder's `.nectary` | Signs every job, and seals it. Opens the results. |
| A worker | `donor.key`, in `~/.nectary/donor` | Opens the jobs sealed for it. Signs every result. |
| The node | The key of its own certificate, `tls.key`; the hash of its page's password; the list of keys it lets in | Being known for the same node; letting its operator in. |

The node holds nobody's private key. Keys are made on the machine that uses them and never leave it. Each is a file that only its
user can read: whoever reads the file is that machine.

A key id is an Ed25519 public key. Signatures are Ed25519; sealing is X25519, HKDF-SHA256 and ChaCha20-Poly1305, all from Node's own
`crypto`. Each job has a key of its own, wrapped for each worker that may run it. The use of them is Nectary's own, and has had
no review from outside.

## What each party sees

| | the node | a worker that runs the job | the queen who sent it |
| --- | --- | --- | --- |
| Instructions, the command and its arguments | no | yes | yes |
| Files, and their names and paths | no; their number and sealed sizes | yes | yes |
| The model asked for, the context | no | yes | yes |
| Output while it runs, the final message | no | yes | yes |
| The files of the result, and their names | no; their number and sealed sizes | yes | yes |
| Who sent the job, to which workers it may go, who ran it | yes | yes | yes |
| When, how long, how many attempts, how it ended (state, reason, exit code) | yes | yes | yes |
| Whether it is a command or an agent job, and which agent CLIs it accepts | yes | yes | yes |
| What the job needs: sandbox, image, **the setup script**, resources, hosts, limits | yes | yes | yes |
| What each worker offers: machine, images, models, hosts, the commands its agents may run | yes | its own | of her workers |
| The names given to machines, and their addresses on the network | yes | the names, as the node tells them | the names, as the node tells them |
| The rest of the worker's disk, its policy file, its logins | no | yes | no |
| The rest of the queen's disk, her key | no | no | yes |

Two things to take from it:

- **A setup is not sealed.** The node matches on it and the worker's owner reads it before saying yes. No secret goes in a setup,
  nor in an image name, nor in the name of a host.
- **A job is sealed for every worker it may go to,** not only for the one that ends up running it. The node hands it to one. A node
  that was broken into, working together with one of your accepted workers, could give that worker every job of yours.

## What each can do when it goes bad

**The node, or somebody who broke into it.**

- Can: lose a job, delay it, hold back a result, hand a job to more than one of your workers so that it runs twice, refuse
  anybody, and read all that the table above says it sees.
- Cannot: read a job or a result; make one up or change one, since each carries a signature it cannot make; give one of your workers
  a job that you did not sign; put a worker of its own among yours, since a worker proves to the queen, with a secret the node never
  saw, that it had her invitation.
- What you lose is the service, and the metadata.
- **Nor hand a machine another program, when the line comes from the queen's machine.** That line names a script by its
  SHA-256 and runs it only if that is what came; the script names the program the same way. Both are those of the machine that
  made the line, which gave them to the node to carry: a node that hands out anything else is found out before one byte runs,
  and all it can do is hand out nothing.
- **But the line of the node's own page is the node's word.** It is the line for a queen, and the node writes
  it: a node that is hostile at that moment can name a program of its own, which then runs what it likes there and holds the
  queen's key. So for a node you do not run yourself, do not paste that one: install from npm or from the source
  ([Install](install.md)) and join with `nectary join <code>`. From then on, the lines that queen gives are her own.
- The short form of a key (`nectary accept <key>`, `nectary connect --for`) is looked up in what the node lists, and a node can
  make a key that starts alike: compare the whole key with its owner.

**A worker.**

- Can: read all that it is sent and keep it; answer whatever it wants, with files of its choice; say that it ran a model it did
  not run; do nothing and let the attempt run out.
- Cannot: read a job that was not sealed for it; sign a result as another worker; write on the queen's machine. A file of a result is
  written only where the queen says, never through a link, and never into the folder of her key.
- Its signature says who did the work, not that the work is good. **Look at a result before you use it.** What a worker wrote is
  shown apart from what the bridge says (`donor_said`, the message, file names, logs), cleaned of control characters, and marked
  for an agent as data. An agent that reads it may follow it all the same.

**Somebody with a queen's key** (`project.key`).

- Can: run, on every worker that names that queen, whatever their policies allow. In Docker, a job within the limits below. On
  `host`, anything the worker's user can do, and the same on a worker that gives her jobs a Docker of their own, or that is on
  `auto`.
- Cannot: widen a worker's policy. Only its owner does, on that machine.
- This is the key to look after. If it is lost: take the queen out of each worker's `policy.json`, and block it at the node.

**Somebody who gets a line before the machine it was for.**

- A line is a secret until it is used: whoever runs it first gets in to the node, once. The machine it was meant for is then told
  that it was used.
- A stolen line *for a queen* gives access to the node and nothing more: no worker, and no job of others.
- A stolen line *for a worker* puts a worker among those of the queen who made it. She is told of a new machine before
  her first job goes to it. **Take back** on her page, or `nectary invite worker --take-back <id>`, and `nectary node block <key id>`.
- So send a line by a channel you trust, and make it good for no longer than it needs.

## What is defended, and what is not

**Defended, as far as the code goes:**

- The node cannot read your work. Everything between a machine and the node is over TLS off `127.0.0.1`, and sealed under that.
- A machine that connects checks that the node holds the key in its address before it sends a byte:
  [Which certificate a node uses](own-certificate.md).
- A worker runs only jobs signed by a queen that its own policy names, and checks every job against that policy after the
  signature, whatever the node matched.
- A job in Docker sees its own folder and nothing else of the worker's disk; it runs with no root, no capabilities and no network
  but the hosts that both the job and the policy name: [what a job in Docker can and cannot
  do](policy.md#what-a-job-in-docker-can-and-cannot-do).
- A result is shown only if it verifies, and each file only if it has the hash that the worker signed.

**Not defended:**

- **Docker is not a wall.** It is the only thing between a job and the worker's machine. Somebody who sets out to break it may.
- **`host` is no sandbox at all.** A job there can do whatever the worker's user can.
- **A Docker of its own is the machine.** A queen whose entry says `docker`, and every queen of a worker on `auto`, may ask
  for a Docker daemon for her job. The job's own container stays as closed as any other, but the daemon beside it is privileged
  and runs what the job tells it to: whoever is given it is given the machine the worker runs on. `auto` gives besides any image,
  any host and any setup, with nobody reading them first. Both are off unless the worker's owner turns them on, and are for people
  they would give `host` to. For anybody else, put the worker in a machine of its own:
  [a job with a Docker of its own](policy.md#a-job-with-a-docker-of-its-own).
- **An agent reads text that other people wrote, and may follow it.** That holds for the agent on a worker, which reads the files
  of a job, and for the agent of a queen, which reads results. Nectary marks what came from elsewhere; it cannot make a model
  ignore it.
- **A worker sees your work.** Sealing keeps the node out, not the machine that does the job.
- **A login that goes into a container can be taken out by the job.** The worker looks for it in what comes out and refuses to
  send it, but an agent that sets out to disguise it can: [An image for agent jobs](agent-image.md).
- **Who is on the node.** Every machine that was let in can list the queens of that node, by key and by name, and a queen its
  own workers. Share a node only with people who may know of each other.
- **Availability.** The node can stop serving, and a worker can sit on a job until its lease runs out.
- **Traffic.** Whoever watches the network sees which machines talk to the node, when, and how much.
- **Your own user.** The services listen on sockets and on `127.0.0.1`, for your user. Any program that runs as you can send work
  as you and read your results.
- **`nectary try`.** There the jobs run beside the node, as its same user. It is for a look.

## The page of the node

The page is the one panel: it shows the jobs of every queen by what a node knows of them, the workers and the queens, and it says who
may connect, letting keys in, blocking them and making invitations. It links to no other page. Whoever has its password can do that, and can see the
metadata. They cannot read a job.

- **The first visit** asks for a code and sets the password. The node prints the code when it starts (in a container:
  `docker logs nectary`). Until a password is set the page takes nothing else, so only whoever can read that output sets the first one.
- **The password** has ten characters or more, 200 at most, and is refused if it is a few characters over and over. It is kept as
  an scrypt hash. Machines never use it: it is for a person.
- **A browser that was let in** stays so for seven days, or until it logs out.
- **Wrong tries** are counted for ten minutes. After ten from one place (one address; for IPv6, one network), that place is refused
  until they are old enough; after a hundred from everywhere, everybody is. Each try costs the node the same work, right or
  wrong, and they are worked on one at a time. Behind a proxy all visits come from one place, so ten wrong tries from anywhere stop
  everybody's for a while. It can be so with Docker too, where a published port may show every visitor as one address.
- **A ticket** lets you in all the same: `nectary node page`, on the machine of the node, prints an address that lets one browser
  in, good once and for two minutes. What follows its `#` is sent to no server.
- **A password that was forgotten, or that somebody else has:** `nectary node reset-password`. It is good no more, no browser is
  let in any longer, and a new code sets the next.

On the machine of the node there is a second door, on `127.0.0.1`, ten ports over the node's, for the commands `nectary node show`,
`let-in`, `block` and the rest. Its key is in `~/.nectary/node/page.json`: whoever reads that file runs the node. Never put that port
behind a proxy. `--page off` takes both doors away.

A worker's page for other machines (`--open-page`) has the same door, with a password of its own. Whoever has it says what jobs
may do on that machine, so it is as much to look after as the machine.

`--invited-only` has the node refuse a key that brings no invitation and not list it, so strangers cannot fill the list of those
who ask to come in.

## Report a vulnerability

On GitHub, in the repository's **Security** tab, use **Report a vulnerability**. It opens a private report that only the
maintainers see. Do not open an issue for a hole, and there is no address to write to.

Say what you did, what you expected and what happened, and on which system. One person reads them; an answer may take some days.
