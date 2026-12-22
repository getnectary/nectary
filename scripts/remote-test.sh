#!/bin/sh
# Types and the whole test suite on a Linux donor, sent from this machine. For working on this
# repository; nothing in Nectary knows of it. Why each step: docs/recipes/project-tests.md
#
#   sh scripts/remote-test.sh        exits 0 when all passed; the reports stay in $CACHE/last
#
# NECTARY_JOBS: the jobs command to use, one program. Default: the one of the trial node, on the owner's Mac.
set -eu

if [ "${1:-}" = --inside ]; then
  # On the donor, in the job's folder.
  code=0
  mv deps tree/node_modules
  cd tree
  node node_modules/typescript/bin/tsc --noEmit > ../out/types.txt 2>&1 || code=1
  echo "types: exit $code"
  node node_modules/vitest/vitest.mjs run --reporter=dot > ../out/tests.txt 2>&1 || code=1
  grep -E '^ *(Test Files|Tests|Duration) |^ *FAIL ' ../out/tests.txt | sort -u | head -40 || true
  exit $code
fi

root=$(cd "$(dirname "$0")/.." && pwd)
jobs=${NECTARY_JOBS:-$HOME/.nectary/trial40/jobs}
CACHE=${XDG_CACHE_HOME:-$HOME/.cache}/nectary-remote-test
cd "$root"

# The dependencies for the donor's system, made again only when what they come from changes.
key=$(cat package.json pnpm-lock.yaml pnpm-workspace.yaml | shasum -a 256 | cut -c1-16)
deps=$CACHE/deps-$key
if [ ! -d "$deps" ]; then
  mkdir -p "$CACHE"
  making=$(mktemp -d "$CACHE/making.XXXXXX")
  trap 'rm -rf "$making"' EXIT
  cp package.json pnpm-lock.yaml pnpm-workspace.yaml "$making"
  printf '\nnodeLinker: hoisted\nsupportedArchitectures:\n  os: [linux]\n  cpu: [x64]\n  libc: [glibc]\n' >> "$making/pnpm-workspace.yaml"
  (cd "$making" && pnpm install --frozen-lockfile --ignore-scripts) >&2
  mv "$making" "$deps"
  trap - EXIT
fi

job=$("$jobs" start --file "$root=tree" --file "$deps/node_modules=deps" \
  --exclude .git --exclude node_modules --exclude .nectary --exclude .mcp.json --exclude settings.local.json --exclude legacy \
  --needs '{"sandbox":"docker","resources":{"arch":"amd64","cpu":16,"memory_mb":16384},"max_wall_s":900,"stall_s":300}' \
  --json -- sh tree/scripts/remote-test.sh --inside |
  node -e 'let t = ""; process.stdin.on("data", (d) => (t += d)).on("end", () => console.log(JSON.parse(t).job_id))')
echo "job $job"

code=0
"$jobs" wait "$job" || code=$?
"$jobs" result "$job" || true
mkdir -p "$CACHE/last"
kept=yes
for file in types.txt tests.txt; do
  "$jobs" get "$job" "$file" --to "$CACHE/last/$file" --force > /dev/null || kept=no
done
# Closed, the node forgets the results: only once they are here.
if [ "$kept" = yes ]; then "$jobs" close "$job"; else echo "job $job is left open: a report did not arrive"; fi
echo "reports: $CACHE/last"
exit "$code"
