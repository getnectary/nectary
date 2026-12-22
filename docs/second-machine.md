# A job on a second machine

How a long `command` job was sent from one machine to another, as it was done in the trial of task 40. The node and the
queen were on one machine (a Mac), the donor alone on the other (Linux, Docker). Everyone involved is trusted: one
owner, one office network.

Nothing here is installed: the three programs run from a copy of this repository with Node 22.

The commands below name every file. `node src/cli/nectary.ts node|donor|bridge|jobs` starts the same programs, keeps the files
of the node and the donor in `~/.nectary` and remembers their flags after the first time (`--help`).

## 1. A certificate for the node

Off `127.0.0.1` the node speaks TLS only. With no public name for the machine, an authority of the owner's own does:

```sh
openssl genrsa -out ca.key 4096
openssl req -x509 -new -key ca.key -days 365 -subj "/CN=nectary trial" -out ca.pem
openssl genrsa -out node.key 2048
openssl req -new -key node.key -subj "/CN=<node address>" -out node.csr
printf 'subjectAltName=IP:<node address>\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n' > ext.cnf
openssl x509 -req -in node.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 365 -extfile ext.cnf -out node.pem
```

`ca.pem` goes to every machine that talks to the node. `ca.key` and `node.key` stay where they were made.

## 2. The donor, on the second machine

1. Copy the repository there, and Node 22. Docker must run for the donor's user, with the containerd image store.
2. Write its policy (`policy.json`). The project's key id is what the bridge prints when it starts (step 4):

   ```json
   {
     "projects": { "<project key id>": { "kinds": ["command"], "sandboxes": ["docker"] } },
     "adapters": [],
     "images": [],
     "resources": { "cpu": 20, "memory_mb": 32768, "arch": "amd64", "os": "linux" },
     "egress": ["github.com"],
     "max_wall_s": 7200,
     "max_out_bytes": 209715200,
     "slots": 1
   }
   ```

   `egress` names every host a job may fetch an input from. `"images": "any"` beside `kinds` lets that project name a
   public image by its digest (`docs/general-image.md` and `docs/toolchains.md` say when each is of use).
3. Start it. The first time it makes its key (`donor.key`, which never leaves the machine) and builds the general
   image, some minutes; then it prints its key id and waits for work:

   ```sh
   NODE_EXTRA_CA_CERTS=ca.pem node src/cli/donor.ts --node https://<node address>:7443 \
     --key donor.key --policy policy.json --work work
   ```

## 3. The node

```sh
node src/cli/node.ts --listen <node address>:7443 --project <project key id> --donor <donor key id> \
  --store node.db --tls-cert node.pem --tls-key node.key
```

It admits those two keys and no other. `--plain` prints lines in place of the live screen, for a log.

## 4. The queen

From the project's folder. The first call makes the project's key in `.nectary/` and prints nothing of it; the
bridge started as an MCP server says the key id on stderr. `--node` and `--donor` are needed on each `jobs` call
unless a bridge was started there once (it keeps them):

```sh
export NODE_EXTRA_CA_CERTS=ca.pem
alias jobs='node src/cli/jobs.ts --node https://<node address>:7443 --donor <donor key id>'
jobs workers
```

`workers` must show the donor online, with its machine and its default image.

## 5. The job

A build from a public repository at one commit, its product in `out/`:

```sh
jobs start --file build.sh \
  --ref '{"kind":"git","url":"https://github.com/<owner>/<repo>.git","commit":"<40 hex>","path":"src"}' \
  --needs '{"sandbox":"docker","resources":{"arch":"amd64","cpu":16,"memory_mb":16384},"egress":["github.com"],"max_wall_s":3600,"max_out_bytes":104857600,"stall_s":300}' \
  -- sh build.sh
```

It prints the job id. Then, with no login to the other machine:

```sh
jobs wait <job>          # follows it; exit 0 when done
jobs status <job>        # what it is doing, why, since when
jobs logs <job>          # what it last printed
jobs result <job>        # its last words and its files, each with its hash
jobs get <job> <file> --to <path>
jobs close <job>
```

A folder of the queen's machine goes with `--file <folder>`, and `--exclude` for what the job does not need.

## What to expect

- A job takes up to some twenty seconds to start: the donor asks for work at intervals.
- "last output … ago" in `status` is as old as the donor's last word to the node, up to twenty seconds.
- The node stopped and started, the donor cut off for less or more than a minute, the queen's machine asleep: the
  job goes on and ends once, with nobody stepping in. Meanwhile `status` says "the node did not answer", or that the
  donor is offline.
- A build that fails ends `failed` with its last lines; one that prints nothing for `stall_s` is said to be stalled
  and goes on.
- A donor stopped in the middle of a job and started again runs that job from its beginning, if the job was started
  with more than one attempt (`--attempts`); the node hands it back once the lease has run out, a minute here. With
  one attempt the job ends `lost`.
- A donor started over SSH with `nohup` dies with the session where logind has `KillUserProcesses=yes`. There,
  `systemd-run --user --unit=<name> <start command>` keeps it up while the user has a session open.
