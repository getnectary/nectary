# The general image

A `command` job that names no image runs in the first of `images` in the donor's policy. The general image
(`images/general/Dockerfile`) is made for that place: a C and C++ toolchain, make, cmake, ninja, git, Node, Python and
the usual archive and download tools. It holds no agent CLI (`docs/agent-image.md`), and it is published nowhere:
each donor builds its own.

**The donor does it by itself.** When it starts, if a project of its policy may run `command` jobs in Docker, and this
machine does not have the image or has an older one than the `Dockerfile`, it builds it before it takes work: some
minutes the first time, nothing after. If the build fails, a donor with another image in its policy goes on with
that one, and one with none stops and says why. `"general_image": false` in the policy turns this off.

By hand, when you want it:

1. Build it, on the donor's machine:

   ```sh
   nectary image build
   ```

   It builds with the donor's docker, puts the image first in `images` by its digest, and writes in
   `image_notes` its version and what it carries. A running donor takes the policy up with no restart. If the
   build fails, the policy stays as it was.

   "docker gives … no digest": Docker is not using the containerd image store. Turn that on in its settings.

2. Look at it from the project's side:

   ```sh
   nectary jobs workers
   ```

   The donor's line says `Default image: general 1: gcc 12, make, cmake 3.25, …`. The donor declares it and nobody
   checks it.

3. After a change of the `Dockerfile` (or an update that brings one), start the donor again, or run `build`. The new image takes
   the first place; the old one leaves the policy, and docker, unless a job is still running in it: then the
   next `build` takes it away. With nothing changed, neither the image nor the policy changes. Several donors on one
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

In a clone of the repository, edit `images/general/Dockerfile`, raise `nectary.general` by one and say in `nectary.notes` what a project should
know of it (256 characters with the version). A tool that one job needs does not belong here: it goes as an
input of that job (`docs/toolchains.md`).

## Images a project chooses

A `command` job may name another image, pinned by digest (`needs.image`). By default it must be in `images` of the
policy. To let a project name any public one, once and for all:

```json
"projects": { "<project id>": { "kinds": ["command"], "sandboxes": ["docker"], "images": "any" } }
```

The donor pulls it when a job asks. The container has the same limits whatever the image; what this costs is the time
of the pull and disk. In the policy, all optional:

| | default | |
|---|---|---|
| `image_registries` | `["docker.io", "ghcr.io"]` | where they may come from |
| `max_image_bytes` | 10 GB | one image: as it travels, before the pull; on this disk, after |
| `image_cache_bytes` | 30 GB | all of them on this disk; past it, the least used go |
| `min_free_bytes` | 5 GB | a pull is not begun, and is stopped, with less than this free where docker keeps its images (not measured when docker runs in a machine of its own, as on a Mac) |
| `max_pull_s` | 3600 | the longest one pull may take |

An image that turns out over `max_image_bytes` once on the disk, or that docker cannot measure, is refused and removed
when the last job that asked for it lets go. Why a pull failed is in the donor's own log: the project is told only that it did.

A job that asks for a GPU, and an agent job, may name only what the owner lists. The donor removes only the images it
pulled for such jobs.
