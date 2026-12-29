# Nectary

For any agent, or person, working in this repository. What it is and how to use it: `README.md`.

## Goal now

Release small: open code, one's own node, invited people only. No hosted service, no billing, no strangers.

What it is for now: a person or a team hands heavy work, the work of agents above all, to machines and subscriptions they
already have and trust. It is worth it when a job sent there costs about what a subagent in a worktree here costs, and does as
much: the whole check of the code runs there, so nobody runs it again here.

Where the two pull apart, the trusted pool decides how a thing is by default, and what a worker needs before it works for people
it does not know is there for it to turn on. Lending a machine to strangers comes after, if somebody asks for it. Signing,
sealing and at least once are for both.

## Shape

queen: the machine that sends work, by the key that signs it. worker: a machine that runs jobs, and decides for itself what they may
do there. The same two words are in the code, in files on disk and in the fields of messages. `project` and `donor`, the words before,
are still taken from a person who types them and read from a disk (`src/cli/old-names.ts`), and nowhere else.

```
 queen (an agent or a person) ── MCP or CLI ──▶ bridge ── HTTPS ──▶ node ◀── HTTPS ── worker ──▶ the job
```

- **Bridge** (`src/bridge`): next to the queen. Holds the queen's key (`queen.key`), signs and seals jobs, checks results.
- **Queen's service** (`src/queen`): one for each machine that sends work, started by the first command that needs it. It has the
  bridge of each queen's key there and the page of its jobs; `nectary bridge`, `nectary jobs` and `nectary top` are its clients.
- **Node** (`src/node`): keeps jobs and results and hands them on. Holds nobody's private key and cannot read a job.
- **Worker** (`src/worker`): asks for work, checks the signature and its own policy, runs the job, signs the result.
- **Protocol** (`src/protocol`): the contract between them: messages, error codes, the table of job states, sealing.
- **Pages** (`src/cli/*-page.html`): of the node, which is the one panel, of a queen and of a worker. `face.css` and `face.js` are what they share, and
  `look.ts` is the same face in a terminal; what is piped stays bare text.
- **Commands** (`src/cli`): `nectary` and its words. `src/runtime` has the real clock and random source; `src/testkit` the false ones.

## What does not bend

- **The node knows nothing of repositories, tasks or code.** A job is instructions or a command, plus files; a result is a
  message and the files of `out/`. No "repo", "patch" or "test run" in the logic of node, worker or bridge.
- **Never a black box.** At any moment the queen can say what state a job is in, why, since when, and what it last printed.
  No job stays stuck, and none is silent.
- **At least once.** A dropped connection, a restarted node and a restarted worker are absorbed. Anything else may end the
  job `failed` with a clear reason, and the queen starts it again.
- **Every write is safe to repeat.** For each call you add, a test that sends it twice.
- **The worker decides for its machine.** Its policy is there and nobody else can widen it. Docker by default; `host` only if it says so.
- **Every error that leaves a function is a `NectaryError`** with a code of the closed list.
- **A job's state changes only through `transition`** of `src/protocol`.
- **No vendor SDK.** Agents are driven through their CLIs. A new dependency is asked for first.
- **Access is not trust.** The node says who may connect to it, and nothing else. Who works for whom is between a queen and her
  workers, in a code the node never sees whole: nothing the node says may add a worker to a queen, or a queen to a worker.
- **How a node is deployed is not in here:** proxies, units and DNS belong to whoever runs it. The one certificate in here is the one
  a node makes for itself, known by the key in its address, so that nobody has to make any.

## Working here

- `pnpm install`, then `pnpm check` (types and tests) passes before and after any change.
- **Every feature comes with tests that give the same result every time:** scripted agents, no real model, no network,
  a virtual clock and seeds. No `sleep`, no `Date.now` outside `src/runtime`.
- Comments say why, not what, and tell no history.
- **The core is locked.** `core.lock` has the hashes of the files listed in `scripts/core-lock.mjs`. If one changes, `pnpm check`
  fails and the commit is blocked. An agent does not update the lock, skip the hook or set `NECTARY_OWNER`: it proposes the change
  and says why. The maintainer reviews it and runs `NECTARY_OWNER=1 pnpm core:lock`.
