# Which certificate a node uses

Off `127.0.0.1` a node speaks TLS only. There are three ways, and the first needs nothing from you.

## Its own

```sh
nectary node --listen <address>:7443
```

The node makes a certificate from a key of its own, kept in `~/.nectary/node/tls.key`, and its address carries that key:

```
https://192.168.1.5:7443#oTGoAVYnUwNqzp9xMgAOgkZrL9M8rnCqnHBMUaYZNyc
```

The codes of `nectary invite queen` and `nectary invite donor` have that address in them, so there is nothing to copy. Whoever
connects checks that the other end holds that key before sending a byte, and checks nothing else: no name, no date, no
authority. Only the connection to the node is trusted this way. The rest of what that program reaches is checked as ever.

- What follows the `#` is no secret. But whoever could change it on its way to you could lead you to a node of theirs, so a
  code goes by a channel you trust.
- A machine that got another address: start the node with `--listen` or `--public-url` for the new one. The key stays the
  same, and so do the keys of everyone. Each machine has to be told the new address: `connect` and `join` again with a new code.
- Where the machine has a name on the network, such as `my-mac.local`, give that and the address may change:
  `--listen 0.0.0.0:7443 --public-url https://my-mac.local:7443`. Every machine has to be able to find that name.
- `tls.key` lost or replaced makes it another node to everyone: they connect again with new codes.
- In a container the node does not do this by itself, since something in front may speak TLS: `--own-certificate`.

## That of a proxy in front

The node stays on `127.0.0.1`, and what brings HTTPS to it has a certificate that any client can check:

```sh
nectary node --public-url https://node.example
```

## One you give it

```sh
nectary node --listen <address>:7443 --public-url https://node.example:7443 --tls-cert node.pem --tls-key node.key
```

Clients check it as any other. If an authority of your own signed it, each program that talks to the node needs
`NODE_EXTRA_CA_CERTS=<ca.pem>`, the agent that starts the bridge included.

## What to expect of a node on your network

- "last output … ago" in `status` is as old as the donor's last word to the node, up to twenty seconds.
- The node stopped and started, or a donor cut off for a minute: the job goes on and ends once, with nobody stepping in.
  Meanwhile `status` says that the node did not answer, or that the donor is offline.
- A build that fails ends `failed` with its last lines. One that prints nothing for `stall_s` is said to be stalled and
  goes on.
- A donor stopped in the middle of a job and started again runs that job from its beginning, if the job was started with
  more than one attempt (`--attempts`). With one attempt the job ends `lost`.
- A donor started over SSH with `nohup` dies with the session where logind has `KillUserProcesses=yes`. There,
  `systemd-run --user --unit=<name> <start command>` keeps it up while the user has a session open.
