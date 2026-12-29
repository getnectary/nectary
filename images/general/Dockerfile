# The image a command job runs in when it names none: what most builds need, and no agent CLI (for
# that see docs/agent-image.md). Built on each worker: nectary image build
#
# Raise nectary.general with each change, and say in nectary.notes what a queen should know of it.
FROM node:26@sha256:92161bd46fb90ae229ff170d73c37f231bb152f52d2264b72b8ac5d00c760f21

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
