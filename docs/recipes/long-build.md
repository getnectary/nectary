# Recipe: a long build on another machine

For a queen, the machine that sends work, that wants a build of minutes or hours done elsewhere, in place of setting up a CI runner. A `command` job:
the worker, the machine that runs it, fetches the source by itself, builds in the image you name, and only the product comes back. The example is
CPython 3.13.1 with PGO and LTO.

With the MCP tools the same words are the fields of `start`: [Jobs from an agent](../mcp.md#start). Every flag used here:
[Jobs from a terminal](../sending-jobs.md).

## 1. Look at the worker first

`nectary jobs workers` says whether it is online, its machine, what its default image holds, and whether a job may name any
public image. With no `image` in the job it runs in that default one ([The general image](../general-image.md)); for a compiler it
does not have, name an image, or bring the tools as an input ([A toolchain as an input](../toolchains.md)).

## 2. The script

`build.sh`. The job starts in a folder with its inputs in it; what is to come back goes to `out/`:

```sh
set -e
cd src
./configure --enable-optimizations --with-lto
make -j16
cp python ../out/python
./python -VV | tee ../out/version.txt
```

- `set -e`, or a build that fails half way ends `done` with an old or missing product.
- `-j` as many as the `cpu` the job asks for. In Docker, `nproc` of GNU says the same; what counts by other means may count the whole machine.
- Do not silence it. What it prints is what `status` and `logs` show, and how a stall is told from work.
- Only the product in `out/`, never the build folder.

## 3. Send it

```sh
nectary jobs start --file build.sh \
  --ref '{"kind":"git","url":"https://github.com/<owner>/<repo>.git","commit":"<40 hex>","path":"src"}' \
  --needs '{"sandbox":"docker","image":"docker.io/library/gcc@sha256:<digest>",
            "resources":{"arch":"amd64","cpu":16,"memory_mb":16384},"egress":["github.com"],
            "max_wall_s":3600,"stall_s":300,"max_out_bytes":104857600}' \
  --attempts 2 -- sh build.sh
```

- **The image by its digest**, so the same job always runs the same bytes. For a public one:
  `docker buildx imagetools inspect gcc:14`. The first use on a worker also pays for its download.
- **The source as a git reference with the whole commit**, never a branch. Its host goes in `egress`, and must be in the
  worker's policy too; the build can then reach that host while it runs. A repository that is not public goes with
  `--file <folder>`, as in [a repository's tests](project-tests.md).
- **`max_wall_s`**: when it is stopped, whatever it is doing. Two or three times what the build should take.
- **`stall_s`**: how long it may print nothing before `status` says it is stalled. It is not stopped. Longer than its
  longest quiet step: a link with LTO says nothing for minutes.
- **`max_out_bytes`**: over it no file comes back and the job fails with `out_too_large`.
- **`--attempts 2`**: a worker that restarts half way begins the build again. With 1, the job ends `lost`. Three if not given.

## 4. Meanwhile

Nothing to do: the job goes on with the queen away. `nectary jobs status <job>` says what it is doing and since when,
`nectary jobs logs <job>` its last lines, and `nectary jobs wait <job>` returns when it ends.

## 5. What to check in the result

```sh
nectary jobs result <job>
nectary jobs get <job> python --to <path>
nectary jobs close <job>
```

- `done`, and the file you expect is in the list, of a size that makes sense. `done` says only that the script ended
  with 0.
- The bridge has checked that each file is the one the worker signed. That it is a good build is yours to check: run it,
  or its tests. A worker's product is a contribution, not a release.
- The result says where the time went: inputs, and the run.
- `failed`: `command_exit_nonzero` brings the last lines printed; `input_fetch_failed` is most often a host missing from
  `egress`; `timeout` is `max_wall_s`.

## Measured

One run, of CPython 3.13.1 in `gcc` 14.4.0, from a Mac to a Linux worker of 20 cores, 16 asked for: 7m 5s on the worker, of which
518 ms for inputs (image and source were there from an earlier run; that one took 15.3 s) and 424 s the build. `python`,
30 904 712 bytes, arrived with the hash the job printed. The same build on the Mac: 1249 s. It was sent with one attempt, and its
script also printed the hash; the rest is as above. Two different machines: it says what a bigger machine nearby is worth, not how
fast Nectary is.
