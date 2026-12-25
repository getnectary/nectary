#!/bin/sh
# Puts Nectary on this machine, from the node that gave this script, and has it join: what follows `sh -s --` is what
# `nectary join` takes. All of it goes in ~/.nectary, or $NECTARY_HOME, and nothing else is changed but a link in ~/.local/bin
# or ~/bin, when the terminal looks for commands there. To take it out: delete that folder and the link.
#
# The line that brought this script names it by its sum, and checked it before running it; the program is checked against
# the sum below. So both are what whoever made the line had, and the node they came through can give nothing else.
set -eu

PACKAGE='@PACKAGE@'
PROGRAM="@ORIGIN@/install/$PACKAGE"
GIVER='the node at @ORIGIN@'

@SHARED@

main() {
  [ $# -gt 0 ] || stop 'the line is not whole: copy it again'
  put
  # This script comes through the input: nothing it starts may read from there.
  "$home/bin/nectary" join "$@" < /dev/null
}

# At the end, so that a script cut on its way does nothing.
main "$@"
