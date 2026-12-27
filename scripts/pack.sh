#!/bin/sh
# Nectary in one file for another machine, which needs only Node 24 or newer: no pnpm, no git, no registry.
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
# What it depends on, as a node hands it out.
node --input-type=module -e "process.stdout.write((await import('$root/src/cli/package.ts')).packageHere().bytes)" | tar -xzf - -C "$made/nectary" node_modules
cat > "$made/nectary/nectary" <<'IN'
#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null ||
  { echo "nectary needs Node 24 or newer; here: $(node --version 2>/dev/null || echo none)" >&2; exit 2; }
exec node "$here/src/cli/nectary.ts" "$@"
IN
chmod +x "$made/nectary/nectary"
# No attributes of macOS: tar on Linux complains of each.
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$root/dist/nectary.tgz" -C "$made" nectary
echo "$root/dist/nectary.tgz"
