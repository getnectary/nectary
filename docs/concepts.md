# Concepts

The words Nectary uses, each for one thing, and how a job lives and ends.

## The pieces

```
 queen (an agent or a person) ── MCP or CLI ──▶ bridge ── HTTPS ──▶ node ◀── HTTPS ── worker ──▶ the job
```

- **Queen.** The machine that sends work, and whoever sends it from there: your agent, through MCP, or you, with `nectary jobs`.
  To the node and to the workers a queen *is* the key that signs her jobs. It says who sends, and nothing about what code. A machine has
  one such key for all its folders, kept in `~/.nectary/project`. A folder can have one of its own, in its `.nectary` (`--here`), and is
  then a queen apart: for work that other workers are to do, or that is to have other permissions.
- **Bridge.** The program beside the queen. It holds her key, signs and seals each job, and checks every result against
  the signature of the worker that made it. It is what the MCP tools and `nectary jobs` speak to.
- **Queen's service.** One process on a machine that sends work. It has the bridge of each queen's key of that machine. Nobody starts
  it: the first command that needs it does. `nectary top` shows in a terminal what it knows: the node, the workers, the jobs and what
  each prints. It has a page of the same too, `http://127.0.0.1:7077`, which `nectary queen` opens; `nectary queen status` and `stop`
  are for the service.
- **Node.** The program in the middle. It keeps jobs and results and hands them on, and it says who may connect. It holds nobody's
  private key and cannot read a job. You run it: there is no service of ours. Its page is the one panel: the jobs of every queen by what
  a node knows of them, the workers, the queens, and who may connect.
- **Worker.** A machine that runs jobs: it asks the node for work, checks the signature and its own policy, runs the job and signs
  the result. The machine is lent, and a worker decides for it: what jobs may do there is what its owner says, and nobody else.

One machine can be all three. Each is known to the others by its key and by nothing else.

Files on disk, and what programs read and write, name the same two in another way: `project` is a queen (`project.key`,
`"projects"` in a policy, `--project`), and `donor` is a worker (`donor.key`, `~/.nectary/donor`, `donor_said`). The commands and flags
`nectary donor`, `nectary invite donor` and `--donor` are still understood, and do the same as those that say worker.

## Keys

- **Key id.** A queen and a worker are each an Ed25519 key. Its public half, written `ed25519:<43 characters>`, is the id. Commands
  that print a key for a person to compare print it **in short**: twelve hex characters.
- **Signed.** Every job carries the signature of its queen, and every result that of its worker. A worker runs nothing that its
  queens did not sign, and a bridge shows no result that does not verify.
- **Sealed.** Instructions, commands, files, their names, output and results are encrypted between a queen and the workers she
  accepted. The node carries them and cannot open them. What stays in the clear is what the node needs to find a worker: see
  [Security](security.md#what-each-party-sees).

## Joining

- **Invitation, and its line.** A line to paste on a new machine, made by a page or by `nectary invite`. It ends in a code that
  begins with `nectary1.`. A line is good for one machine and, unless you say otherwise, for an hour.
  - The line *of a queen* is made at the node. It gives access to the node, and no more.
  - The line *of a worker* is made by its queen. It gives access to the node for one worker, and it carries a secret that
    the node never sees: with it the worker learns whose jobs to take, and proves to that queen that it had the code.
- **Access is not trust.** The node says who may connect to it. Who works for whom is between a queen and her workers: a queen sends
  work only to the workers she accepted, and a worker takes work only from the queens its policy names. Nothing that the node says
  can add one to the other.

How to join machines, with a line or without: [Several machines](office.md).

## A job

A job is one of two things, plus files:

- **A command job** runs a command with its arguments, with no shell around it and no model.
- **An agent job** gives instructions to an agent CLI on the worker (Claude Code, Codex, Kimi, Gemini CLI, OpenCode, Qwen Code), with the login that the worker has.

What goes in and what comes back:

- **Inputs.** Files and folders from the queen's machine, and things the worker fetches by itself: a git commit, or a URL with its
  SHA-256. They are put in an empty folder, the job's working directory.
- **`out/`.** A folder in that working directory. What the job leaves there comes back as the files of the result; nothing else
  does. The result also has a **message**: for an agent its last words, for a command the end of what it printed.
- **Context.** What an agent is to work by: the rules of a repository (`AGENTS.md`, `CLAUDE.md`) and the folders of skills. An agent on
  a worker loads none by itself, so an agent job says its context, if only that there is none.
- **Follow-up.** More instructions for an agent job that ended, `done` or `failed`. The same worker goes on in the same folder, and in
  the same session if there is one.

## Needs

What a job asks of the worker that runs it. The whole list, with defaults and limits, is in
[Jobs from a terminal](sending-jobs.md#needs).

- **Sandbox.** Where the job runs: `docker`, a container; `host`, directly on the worker's machine as the user who started the worker;
  or `any`, which is Docker wherever the worker's policy allows it.
- **Image.** The Docker image of a command job, pinned by its digest. Without one the job runs in the worker's default image.
- **Setup.** A shell script that installs what the image lacks. The worker runs it once, as root, over the image, and keeps what
  comes out for the jobs that bring the same.
- **Resources.** CPU, memory, architecture, system, GPUs.
- **Egress.** The hosts the job may reach. With none named, a job in Docker has no network.
- **Limits.** How long it may run, how long it may stay silent before it is said to be stalled, how big `out/` may be.

The node hands a job only to a worker that offers what it needs. A job that needs more than any worker gives is not refused: it
waits, and its status says for which worker and for which need.

## Policy and approvals

- **Policy.** A file on the worker's machine, `~/.nectary/donor/policy.json`: which queens it works for, what kind of jobs, in
  which sandbox, with how much of the machine, reaching which hosts. Only its owner changes it. Every job is checked against it
  after its signature, whatever the node said. Field by field: [The worker and its policy](policy.md).
- **Approval.** When a job waits for a host, an image or a setup that the policy does not give, the worker's owner can say yes, on
  the worker's page or with `nectary allow`:
  - **once**: that job alone, and nothing is wider after it;
  - **always**: every job of that queen from then on.

  Neither is the default.

## The states of a job

A job is always in exactly one of these, and `status` says which, why and since when.

| state | what it means | what moves it on |
| --- | --- | --- |
| `queued` | It waits for a worker. `status` says what each worker lacks, or that they are busy or offline. | A worker takes it; or it expires; or you stop it. |
| `leased` | A worker holds it and has not started the work: it fetches inputs or pulls an image. | The work starts; or the worker goes silent. |
| `running` | The worker reported that the work started. `status` and `logs` show what it last printed. | It ends; or the worker goes silent; or you stop it. |
| `done` | A result arrived, and the work ended well: a command with exit code 0. An agent job may still take a follow-up. | `close`, or `send`. |
| `failed` | The work ended without success, or every worker that tried refused it. The result says why, and its files are there. An agent job that had begun may still take a follow-up. | `close`, or `send`. |
| `lost` | Its worker stopped answering and no attempts were left. A result that arrives late is still taken. | A late result; or `close`. |
| `expired` | No worker took it in time: 24 hours in the queue. | `close`. |
| `cancelled` | You stopped it. | `close`. |
| `closed` | You are finished with it. The node may delete it and its files. | Nothing. |

A job that is `queued`, `leased` or `running` is **open**; any other is **settled**. Each open state has a deadline that the node
keeps, so no job stays stuck: a queued one expires, and one whose worker is silent for a minute goes back to the queue, or ends
`lost` when it has no attempts left.

A job that did not end `done` has a **reason**, one of a closed list:

- The worker refused it before starting: `policy_project`, `policy_kind`, `policy_adapter`, `policy_image`, `policy_sandbox`,
  `policy_egress`, `policy_resources`, `policy_limits`, `sealed_unreadable`. Another worker may then try.
- The work started and could not finish: `input_fetch_failed`, `input_hash_mismatch`, `agent_crashed`, `agent_no_output`,
  `command_exit_nonzero`, `out_too_large`, `secret_in_output`, `cli_not_logged_in`, `provider_rate_limited`, `cancelled`,
  `donor_error`.
- It ran past its time: `wall_time`.

What each means, and what to do: [Trouble](troubleshooting.md#a-job-failed).

## At least once

Nectary promises that a job you start is done at least once or ends with a clear reason. It does not promise *exactly* once.

- A connection that drops, a node that restarts and a worker that restarts are absorbed. The job goes on, or begins again, with nobody
  stepping in.
- A worker that goes silent in the middle of a job may still be working. The node waits for it a while before it hands the job to
  another, but it cannot know: **the same job may run twice**, on one worker or on two. Write jobs that are safe to run again: build
  from the inputs, write to `out/`, and do not push, publish or pay from inside a job unless doing it twice is harmless.
- How many workers may try, one after another, is the job's **attempts**: three unless you say otherwise. With one attempt, a worker
  lost in the middle ends the job `lost`.
- Anything else may end the job `failed` with its reason. Nothing starts it again for you: you, or your agent, start it again.
- Every call is safe to repeat. `start` with the same `request_id` gives the same job, not a second one.
