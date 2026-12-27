# Trouble

What you see, why, and what to do. Nectary is made to say what is wrong in words: read the whole line first. The three commands
that answer most questions:

```sh
nectary jobs status <job>     # on the machine that sent it: what the job is doing, why, since when
nectary donor status          # on a machine that lends itself: whether it runs, and what waits for its owner
nectary node show             # on the machine of the node: who is let in, who asks, what the jobs do
```

## Setting up

**The browser warns about the certificate of the node's page.**
The node made its own certificate, and no authority vouches for it. It is expected, once for each browser: go on. The node prints
the fingerprint of that certificate when it starts, to compare with what the browser shows. To have no warning, put the node behind
a proxy that has a certificate, or give it one: [Which certificate a node uses](own-certificate.md).

**The page of the node does not open from another machine.**
- It opens on the machine itself but not from elsewhere: the firewall of that machine, or the port is not published. In Docker the
  run needs `-p 7443:7443`.
- The node was started as `nectary node` with no `--listen`: it then listens on `127.0.0.1` only, and so does its page. Start it with
  `--listen <address of the machine>:7443`.
- Use `https://`, not `http://`.

**"that is not the code this node printed when it last started".**
The code of the first visit is made anew each time the node starts, until a password is set. Read it again: `docker logs nectary`,
or the terminal of the node.

**"too many wrong tries: the next is taken in N min".**
Ten wrong passwords from one place stop that place for up to ten minutes. On the machine of the node, `nectary node page` (in
Docker: `docker exec nectary nectary node page`) lets one browser in now. A forgotten password: `nectary node reset-password`.

**"that address was good once, and for two minutes".**
The addresses that `nectary queen`, `nectary donor page` and `nectary node page` print let one browser in, once. Run the command
again for another.

**The pasted line stops.**

| it says | why, and what to do |
| --- | --- |
| `curl: (7)` or `(28)`: cannot connect, or times out | The machine does not reach the node at the address in the line: firewall, another network, or the node told a wrong address on its first visit. Try `curl -k https://<node>:7443/` from there. A node that got another address: [own-certificate.md](own-certificate.md#its-own). |
| `curl: (90)`, a pinned key that does not match | What answers at that address is not the node that made the line, or the node lost its `tls.key`. Do not go on. Make a new line at the node's page. |
| "the node did not give the script this line names: nothing was run" | What came from the node is not what the line was made for, or the node has nothing by that name any more: it lets go of the oldest when it keeps many. Nothing ran. Make a new line where you made this one; if it says the same again, do not go on, and ask whoever runs the node. |
| "the line is not whole: copy it again" | The code at its end was cut. |
| "the invitation is cut or changed: copy it whole" | The same, in the middle of the code. |
| "the invitation was used by another machine", "is past its time", "is taken back" | A line is good for one machine, and for an hour unless said otherwise. Make another. If you did not use it yourself, somebody else did: `nectary node show` lists who came by it, and `nectary node block <key id>` takes it out. |
| "it needs Node 24 or newer, and there is none to get for ..." | The script brings a Node only for macOS and Linux on arm64 and x86-64. Install Node 24 or newer and run the same line again. On Alpine: `apk add nodejs`. |
| "nodejs.org did not give it" | That machine reaches the node and not the internet. Install Node by other means, or bring Nectary as a file: [Install](install.md#from-a-clone). |
| "is no node, or one of a version that knows no codes" | The address is not a node's, or the two programs are of different versions: [Install](install.md#a-newer-version). |

**`nectary: command not found`, after the line ran.**
The command is `~/.nectary/bin/nectary`. It is linked from `~/.local/bin` or `~/bin` only when one of them is in your `PATH`
already. Add `~/.nectary/bin` to your `PATH`, or call it whole.

**Lending a machine: "cannot run docker", "docker does not answer".**
A donor runs jobs in Docker unless told otherwise. Install Docker, or start it (on a Mac, Docker Desktop has to be open), and paste
the line again. With no Docker, the line needs `--host` at its end: jobs then run directly on the machine, as you. Read
[what that means](policy.md#what-a-job-on-host-can-do) first.

**"docker runs ... containers, not linux".**
Docker there is set to Windows containers. A job needs Linux ones.

**"claude would run directly on this machine, with your login: ... add --host".**
An agent CLI runs in Docker only from an image that carries it, with a key in an env file:
[An image for agent jobs](agent-image.md). With the login of the machine it runs on `host`, and you have to say so.

**"kimi runs any command it wants and cannot be limited: add --any-command".**
Every agent CLI but Claude Code, once it works unattended, runs any command. Lending one means allowing that.

**"docker gives ... no digest".**
Docker is not using the containerd image store. Turn it on in Docker's settings.

## A donor is not there

**It is not in `nectary jobs workers`, nor on the page.**
- It joined by a line of this queen: it shows within seconds. If not, the line did not finish on that machine: read what it printed.
- It asked with `nectary connect ... --for`: `workers` says "asks to work for you", with the command to take it,
  `nectary accept <key>`. Compare the key with what that machine printed.
- It was accepted at a queen and the node never let it in: `nectary node show`, on the machine of the node, lists who asks.

**It is listed as offline.**
On that machine, `nectary donor status`.
- "it does not run": the machine was restarted, or the donor stopped. A donor does not come back by itself: `nectary donor start`.
- It runs, and the node does not hear it: the machine sleeps, or lost the network. On a Mac, `caffeinate -s` keeps it awake while it
  is plugged in.
- It died when you logged out of that Linux machine: `nectary donor start` says once what keeps it up, `loginctl enable-linger`.

**"the donor did not start".**
What it said is the next line, and all of it is in `~/.nectary/donor/donor.log`. Most often: Docker does not answer, or the policy
has a field that is not good. The message names the field.

**"policy.json: ...; still using the previous policy".**
An edit of the policy that is not good changes nothing. The line names the field and what is wrong with it. Fix it, and the donor
takes it up by itself.

## A job stays queued

`nectary jobs status <job>` says why, for each donor. A job that no donor can take is not refused: it waits, for up to 24 hours,
and then ends `expired`.

| status says | why, and what to do |
| --- | --- |
| "No donor that accepts this project has been seen yet." | No donor of this project has ever reached the node. See [A donor is not there](#a-donor-is-not-there). |
| "... is ready and takes it at its next claim" | Nothing is wrong. A donor asks for work again within some fifteen seconds. |
| "... is busy with other work" | Its slots are taken. The job starts when one ends. More at once: `slots` in the donor's policy. |
| "... is offline" | See [above](#a-donor-is-not-there). |
| "... does not let a job reach the hosts this one needs" | The job names in `egress` a host that the donor's policy does not open. Its owner can let it: `nectary donor page` or `nectary allow`, there. Or send what it would download as files. |
| "... does not have the image the job needs" | The job names an image the donor does not list, and may not name any. Its owner can let it, the same way. |
| "... has not said yes to the setup the job brings" | The donor's owner reads a new setup before it runs. The same way. Or that donor runs no setup at all: `workers` says which. |
| "... does not offer the sandbox the job needs" | The job asks for `host` and the donor gives Docker only, or the other way round. Leave `sandbox` out to take what the donor gives. |
| "... has not the hardware the job needs" | More CPU or memory than the donor gives one job, another architecture or system, or a GPU. What it lacks is under `node_said`. Ask for less, or have its owner raise `resources`. |
| "... lets a job run for 2h at most (needs.max_wall_s 7200) and this one asks for 8h" | The job asks for more time, or to send back more, than the donor allows a job. `workers` says each donor's limits before any job is started. Start it again asking for less, or have its owner raise `max_wall_s` or `max_out_bytes` in its policy. |
| "... already refused this job: ..." | The donor was handed the job and refused it, for the reason that follows. It is not offered to that donor again: start it again with that mended. |
| "... does not run this kind of job" | An agent job for a donor that lends commands only, or the other way round. |
| "... has none of the agent CLIs the job asks for" | `--agent` names a CLI that the donor does not lend. `workers` says which it has. |
| "... has the agent CLI, or the model, the job asks for paused for now" | The CLI on the donor was rate limited or is not logged in. `workers` says until when. Log in there, or wait. |
| "... does not accept this project" | The donor's policy does not name this queen. It has to join by a line of hers, or its owner adds her key under `projects`. |
| "... is not one the job may go to" | It lacks the model the job asked for, or the job left it out. |
| "... already refused this job" | It took the job and its policy said no. Why is in the result, once every donor has refused. |
| "... had it and went silent, and may still hold the work: the job is kept for it for another ..." | Its donor stopped answering in the middle. The node waits before handing the job to another, so that it does not run twice. Nothing to do. |
| "no known donor can ever run it as things stand" | Every donor lacks something. Read what each lacks; stop the job and start it with other needs, or have a donor's owner allow them. |

**A job waits for the owner of a donor to say yes.** Tell them which job, on which machine and for what. There,
`nectary donor status` shows "a job waits for more than this machine gives", and the page or `nectary allow` shows what it asks:
[When a job asks for more](policy.md#when-a-job-asks-for-more).

## A job runs and something is off

**"Stalled: it has printed nothing for that long."**
The job has been silent for longer than its `stall_s`, five minutes if not given. It is not stopped. A long link or a download may
be quiet for that long; then give it a longer `stall_s`. If it hangs, `nectary jobs stop <job>`.

**"Getting ready ...: pulling an image", for long.**
The first use of an image on a donor pays for its download. The next job in it starts at once.

**"the node does not answer; still trying", in `wait`.**
The node is away or the network is. The job goes on without it, and `wait` goes on asking. When the node is back, so is the job.

**`logs` is behind.**
It is what the donor last told the node, up to twenty seconds ago.

**"(some output was not shown)".**
`wait` joins the ends of the output that the donor reports. The job printed more between two of them than one carries. The whole
of what matters belongs in a file in `out/`.

## A job failed

`nectary jobs result <job>` has the reason, the last lines it printed, and whatever it left in `out/`. What an agent had written
elsewhere is still on its donor for a while, as `status` says: [`send`](sending-jobs.md#send) goes on from there.

| reason | why, and what to do |
| --- | --- |
| `command_exit_nonzero` | The command, or its setup, ended with an error. The last lines say which; `logs` has more. A script without `set -e` may hide the step that failed. |
| `wall_time` | It ran past `max_wall_s`, an hour if not given. Start it with more, up to what the donor's policy allows. |
| `input_fetch_failed` | An input could not be fetched. Most often a `--ref` whose host, or a host it redirects to, is not in `egress` or not in the donor's policy. Also a commit or a URL that is not there, or a download over 2 GiB or ten minutes. |
| `input_hash_mismatch` | A `url` input did not have the SHA-256 the job gave. Check the hash against the vendor's. |
| `out_too_large` | `out/` was over `max_out_bytes`, 50 MiB if not given, so no file came back. Leave only the product there, or ask for more. |
| `agent_crashed` | The agent CLI ended with an error. Its last words are in the result. |
| `agent_no_output` | The agent ended with no message and no files. |
| `cli_not_logged_in` | The agent CLI on the donor is not logged in. Its owner logs in there. |
| `provider_rate_limited` | The model's provider limited the donor. `workers` says until when that CLI is out. |
| `secret_in_output` | What the job produced held a secret of the donor, so nothing was sent. The job, or the agent, has to keep away from it. |
| `cancelled` | It was stopped while it ran. |
| `donor_error` | The donor failed on its side: its disk, its Docker. Its owner finds why in `~/.nectary/donor/donor.log`. Start the job again. |
| `policy_...` | "Refused by every donor that tried": the donor's policy said no, to the project, the kind, the agent CLI or model, the image or setup, the sandbox, the hosts, the hardware, or the limits of time and output. `workers` shows what each donor gives. |
| `sealed_unreadable` | The donor was handed a job that it has no key to open. Start the job again: a new job is sealed for the donors accepted now. |

**A job ended `lost`.**
Its donor stopped answering, and no attempts were left. The work may or may not have been done; a result that arrives late is
still taken. Start it again. With more `--attempts`, the next donor, or the same one once it is back, begins it again by itself.

**A job ended `done` and the product is wrong.**
`done` says only that the command ended with 0, or that the agent finished. Look at the result, and run it.

**"its result does not verify, so it is not shown".**
What the node holds for the job does not carry a good signature of a donor this project accepts. `nectary jobs aside` lists such
entries. Start the job again. If it happens more than once, look at who runs the node.

## The service of a machine that sends work

**"its service did not start: ..."**
The reason follows, and the log is `~/.nectary/queen/queen.log`. `nectary queen status` says whether one runs.

**"nectary works by itself this time, ..."**
The command could not reach the service and did the work in its own process. The job is the same. It is what happens inside an
agent's sandbox, where a service would be held: nothing to fix.

**"its page cannot be at 127.0.0.1:7077: another program is there".**
The first time, the page takes the next free port by itself. Later it keeps the one it had. For another, edit `"page"` in
`~/.nectary/queen/queen.json`, as `127.0.0.1:<port>`, and run `nectary queen stop`.

**The agent does not see the tools.**
A session of Claude Code sees them only if it was started after they were added. `claude mcp list` shows whether `nectary` is
there; if not, [add it](mcp.md#give-the-tools-to-an-agent).

**A job that the agent waits for is not a row in `/tasks`.**
Claude Code remembers for 7 days that a server did not speak MCP `2026-07-28`: after an update of Nectary, start it once with
`MCP_PROTOCOL_NEGOTIATION=auto` in its environment, and it asks again.

**"--node <url> is required, or a project made with nectary join or nectary init".**
This machine was never set up to send work, or `NECTARY_HOME` names another place than the one that was.

## Versions

Keep the node, the queens and the donors of one node on the same version. Signs that they are not:

- "is no node, or one of a version that knows no codes", from `nectary join`;
- "no donor this project accepts says that its agents get the context a job brings", from `start`;
- an error with the code `unsupported_version`, or `internal` with "unknown error code from peer".

What to do: [A newer version](install.md#a-newer-version).

## Error codes

Every error that a command or a tool answers has one code of this list, and a sentence.

| code | what it means |
| --- | --- |
| `bad_request` | What was asked is not well formed: a flag, a field, a path. The sentence names it. |
| `bad_signature` | A message does not carry a good signature. |
| `unsupported_version` | A message of a kind this program does not know: the other side is newer. |
| `expired` | A message is past its time. Most often the clocks of two machines differ by more than a minute: set them. |
| `unauthenticated` | A session with the node ended. The programs open a new one by themselves. |
| `forbidden` | The node does not let this key in, or a path may not be written. |
| `not_found` | No such job, file or invitation. |
| `state_conflict` | The job is not in a state that allows it: `send` to a job that has not ended, that was refused, or that is a command; a file that is already there. |
| `lease_expired` | A donor reported on a job it no longer holds. |
| `donor_lost` | The job's donor went silent. |
| `hash_mismatch` | Bytes did not arrive whole. Sending again can succeed. |
| `missing_blobs` | A job names files the node does not have yet. The bridge uploads them and sends again. |
| `too_large` | Over a limit: a file over 2 GiB, a folder with too much in it, a message too long. |
| `rate_limited` | Too many calls, or too many wrong passwords. It says when to try again. |
| `quota_exceeded` | The node has no room left for this project: close the jobs you are done with. |
| `unavailable` | The node, or the service, does not answer now. Sending again can succeed. |
| `internal` | Something failed that should not. If it repeats, it is a bug: open an issue with the whole line. |

## Still stuck

Open an issue, with what you ran, what you expected and what it said, whole. There is no telemetry: nobody knows that something
failed for you unless you say so. For a security hole, do not open an issue: [Security](security.md#report-a-vulnerability).
