# The node in a container

An image of the node, for wherever containers run. What is in front of it, how it is restarted and how its volume is
copied are up to whoever runs it.

## Build it

From a clone of the repository, on the machine it is to run on or one of the same kind:

```sh
pnpm install && sh scripts/pack.sh          # writes dist/nectary.tgz
docker build -t nectary-node -f nectary/images/node/Dockerfile - < dist/nectary.tgz
```

## Run it

```sh
docker run -d --name node --restart unless-stopped \
  -v nectary-node:/data \
  -p 127.0.0.1:7070:7070 -p 127.0.0.1:7080:7080 \
  nectary-node --public-url https://<address>
```

- **`--public-url`** is the address donors and projects are given. Without one the node does not start. To try it on one
  machine: `http://127.0.0.1:7070`.
- **Port 7070** is plain HTTP. Everything that travels through it can be read on the way, so what is published to others is
  something in front that speaks TLS, never this port.
- **Port 7080** is the page to run the node from. Publish it on `127.0.0.1` only, or not at all: the commands below do the
  same.
- **`/data`** is the node: who is let in, the jobs, their files, the flags it was given. Another container over the same
  volume carries on, and needs no flags. Let one container at a time use it. A folder of the machine in its place has to
  belong to the user 1000.
- After the image's name go the flags of `nectary node`: `--max-gb 20` bounds the files it keeps, `--invited-only` refuses
  a key that brings no invitation.
- It needs no privilege and writes nowhere but in `/data`: `--read-only --tmpfs /tmp --cap-drop ALL
  --security-opt no-new-privileges` is fine.

## Let people in

The commands of `docs/office.md`, inside the container:

```sh
nectary init --node https://<address>                             # on the project's machine: prints its key id
docker exec node nectary node let-in <project key id> --project
docker exec node nectary node invite <project key id>             # the line one machine joins with: a secret, good for an hour
nectary accept <donor key id>                                     # on the project's machine, with what join printed
```

`docker exec node nectary node show` says who is in and what the jobs do, and `docker exec node nectary node page` prints
the address of the page, with its token. If you publish the page under another port, put that one in the address.

## More than one

A node serves several projects, each apart from the rest. For a group that is to share nothing, not even the disk or the
list of who is in, run another container: another name, another volume, other ports, another address.

## A newer version

Build the image again, take the container away and run it over the same volume. Jobs waiting or running are kept: donors
connect again by themselves.
