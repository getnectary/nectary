#!/bin/sh
# Puts Nectary on this machine, from the node that gave this script, and has it join: what follows `sh -s --` is what
# `nectary join` takes. All of it goes in ~/.nectary, or $NECTARY_HOME, and nothing else is changed but a link in ~/.local/bin
# or ~/bin, when the terminal looks for commands there. To take it out: delete that folder and the link.
#
# The line that brought this script names it by its sum, and checked it before running it; the program is checked against
# the sum below. So both are what whoever made the line had, and the node they came through can give nothing else.
set -eu

ORIGIN='@ORIGIN@'
PACKAGE='@PACKAGE@'
ENTRY='@ENTRY@'
NODE='v24.24.0'

say() { printf '%s\n' "$*" >&2; }
stop() { say "nectary: $*"; exit 1; }
quoted() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
sum() { if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1; }
fits() { [ -x "$1" ] && "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' < /dev/null 2> /dev/null; }

# A Node of its own, for a machine that has none or an old one. Nothing else sees it.
get_node() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) build=darwin-arm64 expected=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
    Darwin-x86_64) build=darwin-x64 expected=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
    Linux-aarch64 | Linux-arm64) build=linux-arm64 expected=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    Linux-x86_64) build=linux-x64 expected=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    *) stop "it needs Node 22.18 or newer, and there is none to get for $(uname -s) on $(uname -m): install it and run the same line again" ;;
  esac
  if [ -e /etc/alpine-release ]; then stop 'it needs Node 22.18 or newer: apk add nodejs, and run the same line again'; fi
  node=$home/runtime/node-$NODE-$build/bin/node
  if fits "$node"; then return; fi
  say 'No Node 22.18 or newer here: getting one for Nectary alone, some 55 MB from nodejs.org'
  curl -fL --progress-bar "https://nodejs.org/dist/$NODE/node-$NODE-$build.tar.gz" -o "$made/node.tgz" || stop 'nodejs.org did not give it. Install Node 22.18 or newer, and run the same line again'
  [ "$(sum "$made/node.tgz")" = "$expected" ] || stop 'what came from nodejs.org is not the Node that was expected: nothing was installed'
  mkdir "$made/node"
  tar -xzf "$made/node.tgz" -C "$made/node" --strip-components 1 "node-$NODE-$build/bin/node" "node-$NODE-$build/LICENSE"
  fits "$made/node/bin/node" || stop 'the Node for this system does not run here. Install Node 22.18 or newer, and run the same line again'
  mkdir -p "$home/runtime"
  rm -rf "$home/runtime/node-$NODE-$build"
  mv "$made/node" "$home/runtime/node-$NODE-$build"
}

# Where the terminal looks already: no file of the shell is touched.
link() {
  there=$(command -v nectary || :)
  # By any name or link: a second run finds the one that the first left.
  if [ -n "$there" ] && ! [ "$there" -ef "$home/bin/nectary" ]; then
    say "The command nectary here is another one, $there, and it stays. This one is $home/bin/nectary"
    return
  fi
  [ "$home" = "$HOME/.nectary" ] || return 0
  for dir in "$HOME/.local/bin" "$HOME/bin"; do
    case ":$PATH:" in
      *":$dir:"*)
        mkdir -p "$dir"
        if [ ! -e "$dir/nectary" ] || [ -L "$dir/nectary" ]; then ln -sf "$home/bin/nectary" "$dir/nectary"; fi
        return
        ;;
    esac
  done
}

main() {
  [ $# -gt 0 ] || stop 'the line is not whole: copy it again'
  home=${NECTARY_HOME:-$HOME/.nectary}
  umask 077
  mkdir -p "$home/bin"
  home=$(cd "$home" && pwd)
  made=$(mktemp -d "$home/.installing.XXXXXX")
  trap 'rm -rf "$made"' EXIT
  trap 'exit 1' INT TERM HUP

  node=$(command -v node || :)
  if [ -z "$node" ] || ! fits "$node"; then get_node; fi

  if [ "$(cat "$home/app/.sum" 2> /dev/null || :)" != "$PACKAGE" ]; then
    curl -sSf@CURL@ "$ORIGIN/install/$PACKAGE" -o "$made/nectary.tgz" || stop "the node at $ORIGIN did not give the program"
    [ "$(sum "$made/nectary.tgz")" = "$PACKAGE" ] || stop 'the program did not arrive whole: run the same line again'
    mkdir "$made/app"
    tar -xzf "$made/nectary.tgz" -C "$made/app"
    printf '%s\n' "$PACKAGE" > "$made/app/.sum"
    # Always in the same place: what runs from there finds the new one, and what was set to start it goes on being right.
    if [ -e "$home/app" ]; then mv "$home/app" "$made/before"; fi
    mv "$made/app" "$home/app"
  fi

  # What `nectary` is here. The Node it was installed with may go away, with an update of whatever brought it.
  cat > "$made/nectary" << IN
#!/bin/sh
NECTARY_HOME=\${NECTARY_HOME:-$(quoted "$home")}
export NECTARY_HOME
app=$(quoted "$home/app/$ENTRY")
node=$(quoted "$node")
[ -x "\$node" ] || node=\$(command -v node) || { echo "nectary: the Node it ran with is gone: install Node 22.18 or newer" >&2; exit 1; }
exec "\$node" "\$app" "\$@"
IN
  chmod 755 "$made/nectary"
  mv "$made/nectary" "$home/bin/nectary"
  link

  # This script comes through the input: nothing it starts may read from there.
  "$home/bin/nectary" join "$@" < /dev/null
}

# At the end, so that a script cut on its way does nothing.
main "$@"
