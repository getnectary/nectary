#!/bin/sh
# Puts Nectary @VERSION@ on this machine:
#
#   curl -fsSL @BASE@/install.sh | sh
#   curl -fsSL @BASE@/install.sh | sh -s -- connect <node>
#
# What follows `sh -s --` is what `nectary` is run with once it is here; with nothing, it only says what to run next. All of it
# goes in ~/.nectary, or $NECTARY_HOME, and nothing else is changed but a link in ~/.local/bin or ~/bin, when the terminal looks
# for commands there. Run again, it puts its program in the place of the one that is there. To take it out: delete that folder
# and the link.
#
# The program is checked against the sum below, and SHA256SUMS, beside this script, has the sum of both.

# Nobody checked this script before it runs, and it runs as it arrives. In one pair of braces the shell reads all of it before
# it does any of it, so one cut on its way does nothing.
{
set -eu

PACKAGE='@PACKAGE@'
PROGRAM='@PROGRAM@'
GIVER='@BASE@'

@SHARED@

main() {
  put
  if [ $# -eq 0 ]; then
    called=$home/bin/nectary
    if [ "$(command -v nectary || :)" -ef "$called" ]; then
      called=nectary
    else
      case "$called" in *[!A-Za-z0-9/._-]*) called=$(quoted "$called") ;; esac
    fi
    printf '%s\n' "Nectary @VERSION@ is in $home. What to run next:" \
      "  $called try               a look at all of it on this machine, with nothing kept" \
      "  $called connect <node>    sends work from this machine through a node"
    return
  fi
  # This script comes through the input: nothing it starts may read from there. `nectary connect` may have to ask whether the
  # key of a node is the right one, and asks at the terminal, if there is one to see the question.
  if [ -t 2 ] && (: < /dev/tty) 2> /dev/null; then exec "$home/bin/nectary" "$@" < /dev/tty; fi
  exec "$home/bin/nectary" "$@" < /dev/null
}

main "$@"
}
