# The node in a container

An image of the node, the program that hands jobs on, for wherever containers run. What is in front of it, how it is restarted and how its volume is
copied are up to whoever runs it.

## Have a look first

All of Nectary in one container, with a job done: a node, a queen (the machine that sends work) and a worker (a machine that runs jobs).

```sh
docker run --rm -it -p 127.0.0.1:7077-7079:7077-7079 ghcr.io/getnectary/nectary try
```

It prints the addresses of the three pages and what to try next. Ctrl-C ends it and nothing is kept. It is not to work with: there the
jobs run beside the node, as its same user. Without Docker, `nectary try` does the same on the machine as it is.

## Run it

```sh
docker run -d --name nectary --restart unless-stopped -p 7443:7443 -v nectary:/data ghcr.io/getnectary/nectary
docker logs nectary      # its page, and the code that the first visit asks for
```

Open `https://<address of this machine>:7443`. The browser warns once, since nobody but the node vouches for its
certificate: go on. The page asks for the code, for a password, and at which address other machines reach this node; from
then on everything about the node is done there: it is the one panel, with the jobs of every queen by what a node knows, the workers,
the queens, and who may connect.

- **`/data`** is the node: who is let in, the jobs, their files, the password, the flags it was given. Another container
  over the same volume carries on, and needs no flags. Let one container at a time use it. A folder of the machine in its
  place has to belong to the user 1000.
- After the image's name go the flags of `nectary node`: `--max-gb 20` bounds the files it keeps, `--invited-only` refuses
  a key that brings no invitation, `--public-url https://<address>:7443` fixes the address, and the page no longer asks
  for it.
- It needs no privilege and writes nowhere but in `/data`: `--read-only --tmpfs /tmp --cap-drop ALL
  --security-opt no-new-privileges` is fine.

## From a terminal

The commands of the node work inside:

```sh
docker exec nectary nectary node show                   # who is in, and what the jobs do
docker exec nectary nectary invite queen laptop         # the line for one queen
docker exec nectary nectary node page                   # an address that lets one browser in, good once
docker exec nectary nectary node reset-password         # the password is good no more: a new code sets the next
```

## Behind something that speaks TLS

A proxy with a certificate that any browser takes. The node then speaks plain HTTP to it, and everything that travels there
can be read: publish the port on `127.0.0.1`, or on a network of containers that has the two of them only.

```sh
docker run -d --name nectary -p 127.0.0.1:7443:7443 -v nectary:/data ghcr.io/getnectary/nectary \
  --behind-proxy --public-url https://node.example
```

The proxy passes on the whole of that address, `/v1/` and the rest, and cuts no answer that takes less than a minute.
To the node all visits then come from the proxy, so wrong passwords from anywhere stop everybody's for ten minutes:
`nectary node page` lets you in all the same.

## Build it

From a clone of the repository, on the machine it is to run on or one of the same kind. It needs Docker and nothing else:

```sh
docker build -t nectary -f images/node/Dockerfile .
```

## More than one

A node serves several queens, each apart from the rest. For a group that is to share nothing, not even the disk or the
list of who is in, run another container: another name, another volume, another port (`-p 7444:7443`).

## A newer version

Take the container away and run the new image over the same volume. Jobs waiting or running are kept: the machines connect
again by themselves.
