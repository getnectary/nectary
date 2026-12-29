# A node in a container, built from this repository with nothing but docker: docs/node-image.md
#
# The base is the image workers already use for a job's way out (src/worker/docker-runner.ts).
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base

# Apart, so that pnpm and what it downloads stay out of the image. A test, which reaches no network, brings this
# stage from a folder.
FROM base AS deps
WORKDIR /deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npx --yes pnpm@12.23.0 install --prod --frozen-lockfile --ignore-scripts --config.node-linker=hoisted

FROM base
COPY package.json /app/
COPY --from=deps /deps/node_modules /app/node_modules
COPY src /app/src
# For the machines that join: the node hands them this program whole, and a worker builds its image from it.
COPY images/general /app/images/general
# `docker exec <container> nectary node show` and the rest. /data is the node: what it knows is there and nowhere else.
RUN ln -s /app/src/cli/nectary.ts /usr/local/bin/nectary && mkdir -m 700 /data && chown node:node /data

ENV NECTARY_HOME=/data
USER node
WORKDIR /data
VOLUME /data
# The machines and the page to run it from, over TLS. With --behind-proxy, plain HTTP for something in front that speaks it.
# What `docker exec` speaks to stays inside.
EXPOSE 7443
# `nectary node` with what a container needs (src/cli/nectary.ts), and the flags given after the name of the image; or, with
# `try` there, all of Nectary in this one container, to have a look.
ENTRYPOINT ["nectary", "in-container"]
