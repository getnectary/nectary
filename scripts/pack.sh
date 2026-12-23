#!/bin/sh
# Nectary in one file for another machine, which needs only Node 22.18 or newer: no pnpm, no git, no registry.
#
#   sh scripts/pack.sh        writes dist/nectary.tgz
#   there:  tar xzf nectary.tgz && ./nectary/nectary join <code>
#
# Not an npm package: node does not run TypeScript under node_modules.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
made=$(mktemp -d)
trap 'rm -rf "$made"' EXIT
mkdir -p "$made/nectary/node_modules" "$root/dist"
cd "$root"
cp -R src images docs package.json "$made/nectary/"
cp -RL node_modules/zod "$made/nectary/node_modules/zod"
cat > "$made/nectary/nectary" <<'IN'
#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' 2>/dev/null ||
  { echo "nectary needs Node 22.18 or newer; here: $(node --version 2>/dev/null || echo none)" >&2; exit 2; }
exec node "$here/src/cli/nectary.ts" "$@"
IN
chmod +x "$made/nectary/nectary"
# No attributes of macOS: tar on Linux complains of each.
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$root/dist/nectary.tgz" -C "$made" nectary
echo "$root/dist/nectary.tgz"
