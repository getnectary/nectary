# Security

Nectary is early: one person's work, and nobody from outside has audited it. What it defends and what it does not is said plainly
in the README, under [Who it is not for](README.md#who-it-is-not-for), and at length in [docs/security.md](docs/security.md). Read
them before you let a machine in.

## Reporting a hole

Use **Report a vulnerability** in the [Security tab](https://github.com/getnectary/nectary/security/advisories/new) of the
repository. It opens a private conversation with the maintainer. Do not open a public issue, and do not send the details anywhere else.

Say, as far as you can:

- which piece it is in: the node, a worker (a machine that runs jobs), a queen (the machine that sends work), or a page;
- the version, or the commit, and how that piece was started;
- what somebody has to hold to use it: nothing, a place on the node, a worker's key, a queen's key;
- the steps, or a small program, that show it.

It is one person's free time, so there is no promised time for an answer. You will be told that the report arrived, what was found,
and when a fix is out; your name goes with the fix if you want it there.

## What counts

A hole is anything that breaks what the README promises. Above all:

- the node, or somebody who broke into it, reads a job, makes one up, changes one, or joins a worker to a queen;
- a job in Docker reaches the worker's disk outside its folder, a host that the worker's policy does not name, or more of the machine
  than its limits;
- something that anybody but its owner says widens a worker's policy;
- a page of the node, of a worker or of a queen does something for a visitor who did not give its password, or for another
  site open in the same browser.

## What does not

- A job with `"sandbox":"host"` doing what the worker's user can do: that is what `host` means.
- An agent following text that it read in the files of a job.
- A worker that answers falsely. Its signature says who did the work, not that the work is good.
- Somebody who already holds a queen's key, in `~/.nectary/project`, running what the workers' policies allow.
- The node losing or delaying jobs: it can, and the job says so.

## Versions

Only the newest release is mended.
