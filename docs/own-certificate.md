# Which certificate a node uses

Off `127.0.0.1` a node, the program that hands jobs on, speaks TLS only. There are three ways, and the first needs nothing from you.

## Its own

```sh
nectary node --listen <address>:7443
```

The node makes a certificate from a key of its own, kept in `~/.nectary/node/tls.key`, and its address carries that key:

```
https://192.168.1.5:7443#oTGoAVYnUwNqzp9xMgAOgkZrL9M8rnCqnHBMUaYZNyc
```

The codes of `nectary invite queen` (for the machine that sends work) and `nectary invite worker` (for one that runs jobs) have that address in them, so there is nothing to copy. Whoever
connects checks that the other end holds that key before sending a byte, and checks nothing else: no name, no date, no
authority. Only the connection to the node is trusted this way. The rest of what that program reaches is checked as ever.

- What follows the `#` is no secret. But whoever could change it on its way to you could lead you to a node of theirs, so a
  code goes by a channel you trust.
- A machine that got another address: start the node with `--listen` or `--public-url` for the new one. The key stays the
  same, and so do the keys of everyone. Each machine has to be told the new address: `connect` and `join` again with a new code.
- Where the machine has a name on the network, such as `my-mac.local`, give that and the address may change:
  `--listen 0.0.0.0:7443 --public-url https://my-mac.local:7443`. Every machine has to be able to find that name.
- `tls.key` lost or replaced makes it another node to everyone: they connect again with new codes.
- Browsers do not take a certificate with a key of that kind, so at the same port they are shown a second one, whose key comes
  from the first. They warn, once, since no authority vouches for it: go on. The start of the node prints its fingerprint,
  for whoever wants to compare it with what the browser shows. It is kept in `~/.nectary/node/browser.pem`.
- The line that the page gives for a new machine has `curl` check both keys before it takes a byte (`--pinnedpubkey`): its `-k`
  leaves out the authorities, and not the check.

## That of a proxy in front

The node stays on `127.0.0.1`, and what brings HTTPS to it has a certificate that any client can check:

```sh
nectary node --public-url https://node.example
```

In a container, where it cannot stay on `127.0.0.1`, `--behind-proxy` as well:
[The node in a container](node-image.md#behind-something-that-speaks-tls).

## One you give it

```sh
nectary node --listen <address>:7443 --public-url https://node.example:7443 --tls-cert node.pem --tls-key node.key
```

Clients check it as any other. If an authority of your own signed it, each program that talks to the node needs
`NODE_EXTRA_CA_CERTS=<ca.pem>`, the agent that starts the bridge included.

## What to expect of a node on your network

- "last output … ago" in `status` is as old as the worker's last word to the node, up to twenty seconds.
- The node stopped and started, or a worker cut off for a minute: the job goes on and ends once, with nobody stepping in.
  Meanwhile `status` says that the node did not answer, or that the worker is offline.
- A build that fails ends `failed` with its last lines. One that prints nothing for `stall_s` is said to be stalled and
  goes on.
- A worker stopped in the middle of a job and started again runs that job from its beginning, if the job was started with
  more than one attempt (`--attempts`). With one attempt the job ends `lost`.
- Where logind ends what a user leaves running (`KillUserProcesses=yes`), a worker started over SSH with `nohup` dies with the
  session. `nectary worker start` starts it through `systemd-run --user` there, and says what keeps it up after you log out:
  `loginctl enable-linger`.
