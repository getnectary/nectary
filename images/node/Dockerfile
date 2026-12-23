# A node in a container. Its context is the package that scripts/pack.sh writes; how to build and run it:
# docs/node-image.md
#
# The base is the image donors already use for a job's way out (src/donor/docker-runner.ts).
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

COPY nectary/package.json /app/
COPY nectary/node_modules /app/node_modules
COPY nectary/src /app/src
# `docker exec <container> nectary node show` and the rest. /data is the node: what it knows is there and nowhere else.
RUN ln -s /app/src/cli/nectary.ts /usr/local/bin/nectary && mkdir -m 700 /data && chown node:node /data

ENV NECTARY_HOME=/data
USER node
WORKDIR /data
VOLUME /data
# 7070: donors and projects, in plain HTTP, for something in front that speaks TLS. 7080: the page to run it from,
# to be published on 127.0.0.1 only.
EXPOSE 7070 7080
ENTRYPOINT ["nectary", "node", "--in-container", "--listen=0.0.0.0:7070", "--page=0.0.0.0:7080"]
