# A node in a container, built from this repository with nothing but docker: docs/node-image.md
#
# The base is the image donors already use for a job's way out (src/donor/docker-runner.ts).
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base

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
# `docker exec <container> nectary node show` and the rest. /data is the node: what it knows is there and nowhere else.
RUN ln -s /app/src/cli/nectary.ts /usr/local/bin/nectary && mkdir -m 700 /data && chown node:node /data

ENV NECTARY_HOME=/data
USER node
WORKDIR /data
VOLUME /data
# 7070: donors and projects, in plain HTTP for something in front that speaks TLS, or in TLS with --own-certificate.
# 7080: the page to run it from, to be published on 127.0.0.1 only.
EXPOSE 7070 7080
ENTRYPOINT ["nectary", "node", "--in-container", "--listen=0.0.0.0:7070", "--page=0.0.0.0:7080"]
