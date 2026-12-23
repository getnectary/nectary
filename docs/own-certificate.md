# A node on your network, with a certificate of your own

For machines on one network, with no public name and no tunnel. Off `127.0.0.1` the node speaks TLS only, so it needs a
certificate, and an authority of your own can sign it.

`<address>` below is the address of the node's machine on that network.

## 1. The certificate

```sh
openssl genrsa -out ca.key 4096
openssl req -x509 -new -key ca.key -days 365 -subj "/CN=my nectary" -out ca.pem
openssl genrsa -out node.key 2048
openssl req -new -key node.key -subj "/CN=<address>" -out node.csr
printf 'subjectAltName=IP:<address>\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n' > ext.cnf
openssl x509 -req -in node.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 365 -extfile ext.cnf -out node.pem
```

`ca.pem` goes to every machine that talks to the node. `ca.key` and `node.key` stay where they were made.

## 2. The node

```sh
export NODE_EXTRA_CA_CERTS=$PWD/ca.pem
nectary node --listen <address>:7443 --public-url https://<address>:7443 --tls-cert node.pem --tls-key node.key
```

In another terminal, with the same variable, and after the node has started: that is how `init` knows the node is on
this machine and lets the project in.

```sh
nectary init --node https://<address>:7443
nectary invite
```

Every terminal that runs `nectary` needs that variable, and so does the agent that starts the bridge: with Claude Code,
`-e NODE_EXTRA_CA_CERTS=<path of ca.pem>` in the `claude mcp add` line.

## 3. Each other machine

```sh
export NODE_EXTRA_CA_CERTS=$PWD/ca.pem
nectary join <code>
```

And `nectary accept` where `invite` was run. The rest is in `office.md`.

## What to expect

- "last output … ago" in `status` is as old as the donor's last word to the node, up to twenty seconds.
- The node stopped and started, or a donor cut off for a minute: the job goes on and ends once, with nobody stepping in.
  Meanwhile `status` says that the node did not answer, or that the donor is offline.
- A build that fails ends `failed` with its last lines. One that prints nothing for `stall_s` is said to be stalled and
  goes on.
- A donor stopped in the middle of a job and started again runs that job from its beginning, if the job was started with
  more than one attempt (`--attempts`). With one attempt the job ends `lost`.
- A donor started over SSH with `nohup` dies with the session where logind has `KillUserProcesses=yes`. There,
  `systemd-run --user --unit=<name> <start command>` keeps it up while the user has a session open.
