# A toolchain as an input

A `command` job runs in the default image of a worker, the machine that runs jobs ([The general image](general-image.md); `nectary jobs workers` says what it
carries). What it needs beyond that, it brings: an archive the vendor already publishes, as a `url` input with its sha256. The
worker keeps the archive in its cache, so it is downloaded once; the job unpacks it in its own folder and puts it in its PATH.
Nothing changes on the worker.

It works for what runs from the folder it is unpacked in: Go, a JDK, Node, Rust, a compiler. It does not for what
`apt install` puts in the system: that is a setup ([What a job installs by itself](general-image.md#what-a-job-installs-by-itself)).

Three things to know first:

- **The sha256.** From the vendor's own list if there is one; if not, download the archive once and
  `shasum -a 256` it.
- **The hosts.** The host of the URL must be in `needs.egress`, and in the worker's policy; so must any host it
  redirects to. `start` refuses the job if the first is missing. To see the rest:

  ```sh
  curl -sIL <url> | grep -i '^location'
  ```

  The job's own container reaches those hosts too, while it runs.
- **The machine.** Linux, and the worker's `arch`: ask for it in `needs.resources` (`"arch": "arm64"`), since the archive
  is for one only.

## Go: a small archive

57 MB. `go.dev` redirects to `dl.google.com`; the hashes are at `https://go.dev/dl/?mode=json&include=all`.

```sh
nectary jobs start --file hello \
  --ref '{"kind":"url","url":"https://go.dev/dl/go1.25.0.linux-arm64.tar.gz","sha256":"05de75d6994a2783699815ee553bd5a9327d8b79991de36e38b66862782f54ae","path":"go.tar.gz"}' \
  --needs '{"resources":{"arch":"arm64"},"egress":["go.dev","dl.google.com"]}' \
  -- sh -c 'set -e
    mkdir -p tools && tar -xzf go.tar.gz -C tools
    export PATH="$PWD/tools/go/bin:$PATH"
    cd hello && go build -o ../out/hello .'
```

`out/` is there when the job starts. A module with dependencies also needs `proxy.golang.org` and `sum.golang.org` in the
egress, or its `vendor` folder passed with it.

## Clang 19: a large archive

1.1 GB, 7.6 GB unpacked. The whole of it with `tar -xJf` took 259 s, which every run pays. Two changes make that
bearable: `xz -T0` uses all the cores (if the archive was made in blocks: `xz -l` says how many), and `tar` writes
only what the build uses.

The script of the job, `build.sh`:

```sh
set -e
mkdir -p tools
xz -T0 -dc clang.tar.xz | tar -x -C tools --strip-components=1 --wildcards \
  '*/bin/clang' '*/bin/clang++' '*/bin/clang-19' '*/bin/lld' '*/bin/ld.lld' \
  '*/bin/llvm-ar' '*/bin/llvm-ranlib' '*/bin/llvm-profdata' '*/lib/clang/*'
export PATH="$PWD/tools/bin:$PATH" CC=clang CXX=clang++ LDFLAGS=-fuse-ld=lld
cd cpython
./configure --enable-optimizations --with-lto
make -j"$(nproc)"
cp python ../out/
```

```sh
nectary jobs start --file build.sh \
  --ref '{"kind":"git","url":"https://github.com/python/cpython.git","commit":"067145177975eadd61a0c907d0d177f7b6a5a3de","path":"cpython"}' \
  --ref '{"kind":"url","url":"https://github.com/llvm/llvm-project/releases/download/llvmorg-19.1.7/clang+llvm-19.1.7-aarch64-linux-gnu.tar.xz","sha256":"a73d9326e5d756e3937df6a9f621664d76403b59119f741901106b387e53a6ae","path":"clang.tar.xz"}' \
  --needs '{"resources":{"arch":"arm64"},"egress":["github.com","release-assets.githubusercontent.com"],"max_wall_s":3600}' \
  -- sh build.sh
```

An archive is at most 2 GiB, and its download at most 10 minutes. What the job unpacks counts against its disk
(`max_disk_bytes` of the worker's policy).
