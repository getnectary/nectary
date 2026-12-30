# The general image

A `command` job that names no image runs in the first of `images` in the policy of the worker, the machine that runs it. The general image
(`images/general/Dockerfile`) is made for that place: a C and C++ toolchain, make, cmake, ninja, git, Node, Python and the usual
archive and download tools. It holds no agent CLI ([An image for agent jobs](agent-image.md)), and it is published nowhere: each
worker builds its own.

**The worker does it by itself.** When it starts, if a queen (a machine that sends work) of its policy may run `command` jobs in Docker, and this
machine does not have the image or has an older one than the `Dockerfile`, it builds it behind the work: some minutes the
first time, nothing after. Meanwhile a job that names no image runs in the older one or, the first time, in a small one
with Node and a shell (55 MB), and `nectary jobs workers` says which. If the build fails, the worker goes on with the image
it has, says why in its log and on its page, and tries again the next time it starts. `"general_image": false` in the policy turns
this off.

By hand, when you want it:

1. Build it, on the worker's machine:

   ```sh
   nectary image build
   ```

   It builds with the worker's docker, puts the image first in `images` by its digest, and writes in
   `image_notes` its version and what it carries. A running worker takes the policy up with no restart. If the
   build fails, the policy stays as it was.

   "docker gives … no digest": Docker is not using the containerd image store. Turn that on in its settings.

2. Look at it from the queen's side:

   ```sh
   nectary jobs workers
   ```

   The worker's line says `default image: general 1: gcc 12, make, cmake 3.25, …`. The worker declares it and nobody
   checks it.

3. After a change of the `Dockerfile` (or an update that brings one), start the worker again, or run `build`. The new image takes
   the first place; the old one leaves the policy, and docker, unless a job is still running in it: then the
   next `build` takes it away. With nothing changed, neither the image nor the policy changes. Several workers on one
   machine each keep their own: the tag in docker ends with a mark of the policy it belongs to.

Your own words in `image_notes` stay through a build; only the version in front of them moves.

## The same image on several machines

Two builds on two machines are not the same bytes. When that matters, build once and pass the file:

```sh
nectary image save general.tar     # on the one that built it
nectary image load general.tar     # on each of the others
```

The digest is the same on all of them. The machines must be of the same kind: an image built on arm64 is
refused on amd64.

## Changing what it carries

In a clone of the repository, edit `images/general/Dockerfile`, raise `nectary.general` by one and say in `nectary.notes` what a
queen should know of it (256 characters with the version). A tool that one job needs does not belong here: it goes as an input
of that job ([A toolchain as an input](toolchains.md)).

## Images a queen chooses

A `command` job may name another image, pinned by digest (`needs.image`). By default it must be in `images` of the
policy. To let a queen name any public one, once and for all:

```json
"queens": { "<the queen's key>": { "kinds": ["command"], "sandboxes": ["docker"], "images": "any" } }
```

The worker pulls it when a job asks. The container has the same limits whatever the image; what this costs is the time
of the pull and disk. In the policy, all optional:

| | default | |
|---|---|---|
| `image_registries` | `["docker.io", "ghcr.io"]` | where they may come from |
| `max_image_bytes` | 10 GB | one image: as it travels, before the pull; on this disk, after |
| `image_cache_bytes` | 30 GB | all of them on this disk; past it, the least used go |
| `min_free_bytes` | 5 GB | a pull is not begun, and is stopped, with less than this free where docker keeps its images (not measured when docker runs in a machine of its own, as on a Mac) |
| `max_pull_s` | 3600 | the longest one pull may take |

An image that turns out over `max_image_bytes` once on the disk, or that docker cannot measure, is refused and removed
when the last job that asked for it lets go. Why a pull failed is in the worker's own log: the queen is told only that it did.

A job that asks for a GPU, and an agent job, may name only what the owner lists. The worker removes only the images it
pulled for such jobs.

## What a job installs by itself

A tool that unpacks in a folder comes as an input ([A toolchain as an input](toolchains.md)). A system package does not: the job
runs with no root and the image closed to writing. For that, a job brings a **setup** (`needs.setup`): a shell script.

```sh
nectary jobs start --needs '{"setup":"apt-get update && apt-get install -y vlc","egress":["deb.debian.org"]}' -- ./run-tests.sh
```

The worker runs it once, as root, over the job's image, and keeps what comes out as an image of its own
(`nectary-setup:…`). The job then runs in that image, closed as any other. The next job that brings the very same
script over the same image starts in it at once; a script changed by one character makes another image. So a setup is
kept small and the same from job to job.

An agent job brings one in the same way, and it runs over the image that carries the agent's CLI:

```sh
nectary jobs start --agent claude --instructions task.md \
  --needs '{"setup":"apt-get update && apt-get install -y blender","egress":["deb.debian.org"]}'
```

With `"resources": {"gpu": true}` the job has the worker's cards too, where it lends them. The driver comes with them; whether a program
uses the card is up to how it was built, and the one of a distribution may not: then the setup downloads the maker's own.

- It sees none of the job's files, and nothing of the worker's disk.
- Its network is the job's: the hosts in `needs.egress` that the worker lets it reach, through the proxy.
- It is not sealed: the node sees it, as it sees the image and the hosts. No secret goes in it.
- If it fails, the job ends `failed` (`command_exit_nonzero`), with what it printed in the logs. Nothing is kept.
- The images it makes count with those pulled: `max_image_bytes` for one, `image_cache_bytes` for all, the least
  used removed first. It may run for `max_pull_s` at most.
- Never outside Docker. For a job that asks for a GPU it runs without the cards: the job has them, once it starts.

**The owner of the worker says yes first.** A job with a setup nobody said yes to waits. The page of that machine shows it whole, with a
button for that job alone and one for that setup from now on. In a terminal there:

```sh
nectary allow                          # the jobs that wait, and what each asks
nectary allow <job>                    # its setup, whole
nectary allow <job> --once             # that job alone
nectary allow <job> --always           # that setup, for every job of that queen from now on
nectary allow <job> --always --any-setup   # any setup she brings: none is shown again
```

In the policy this is `setups` of that queen: the list of those said yes to, each by the SHA-256 of its text, or `"any"`.

```json
"queens": { "<the queen's key>": { "kinds": ["command"], "sandboxes": ["docker"], "setups": "any" } }
```

What saying yes means: that script runs as root in a container of this machine, with what Docker gives any container.
It is the same trust as building an image somebody else wrote. The job itself never has it.
