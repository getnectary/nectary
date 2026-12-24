# The node in a container

An image of the node, for wherever containers run. What is in front of it, how it is restarted and how its volume is
copied are up to whoever runs it.

## Build it

From a clone of the repository, on the machine it is to run on or one of the same kind. It needs Docker and nothing else:

```sh
docker build -t nectary-node -f images/node/Dockerfile .
```

## Run it

```sh
docker run -d --name node --restart unless-stopped \
  -v nectary-node:/data \
  -p 7443:7070 -p 127.0.0.1:7080:7080 \
  nectary-node --own-certificate --public-url https://<address of this machine>:7443
```

- **`--own-certificate`** has the node speak TLS itself, with a certificate it makes and that the codes carry the key of
  (`own-certificate.md`). Without it port 7070 is plain HTTP, for something in front that speaks TLS: then publish it as
  `-p 127.0.0.1:7070:7070`, never to others, since everything that travels through it can be read on the way.
- **`--public-url`** is the address the codes give. Without one the node does not start.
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

```sh
docker exec node nectary invite queen laptop      # prints the line for one machine that is to send work
```

The rest is in `docs/office.md`, and nothing of it is done here: that machine runs the line, and invites its own donors.

`docker exec node nectary node show` says who is in and what the jobs do, and `docker exec node nectary node page` prints
the address of the page, with its token. If you publish the page under another port, put that one in the address.

## More than one

A node serves several projects, each apart from the rest. For a group that is to share nothing, not even the disk or the
list of who is in, run another container: another name, another volume, other ports, another address.

## A newer version

Build the image again, take the container away and run it over the same volume. Jobs waiting or running are kept: donors
connect again by themselves.
