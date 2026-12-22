# The image a command job runs in when it names none: what most builds need, and no agent CLI (for
# that see docs/agent-image.md). Built on each donor: node src/cli/image.ts build
#
# Raise nectary.general with each change, and say in nectary.notes what a queen should know of it.
FROM node:24@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential cmake ninja-build pkg-config \
      git python3 python3-venv \
      curl wget ca-certificates \
      tar gzip bzip2 xz-utils zstd zip unzip \
      file jq patch rsync \
 && rm -rf /var/lib/apt/lists/*

LABEL nectary.general=1
LABEL nectary.notes="gcc 12, make, cmake 3.25, ninja, git, node 24, python 3.11, curl, wget, jq, zstd, zip"
