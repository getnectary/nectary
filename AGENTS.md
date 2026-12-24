# Nectary

For any agent, or person, working in this repository. What it is and how to use it: `README.md`.

## Goal now

Release small: open code, one's own node, invited people only. Donors from outside come after, if somebody asks for them.
No hosted service, no billing, no strangers.

## Shape

```
 queen (an agent or a person) ── MCP or CLI ──▶ bridge ── HTTPS ──▶ node ◀── HTTPS ── donor ──▶ the job
```

- **Bridge** (`src/bridge`): next to the queen. Holds the project's key, signs and seals jobs, checks results.
- **Queen's service** (`src/queen`): one for each machine that sends work, started by the first command that needs it. It has the
  bridges of her projects and the page of her jobs; `nectary bridge` and `nectary jobs` are its clients.
- **Node** (`src/node`): keeps jobs and results and hands them on. Holds nobody's private key and cannot read a job.
- **Donor** (`src/donor`): asks for work, checks the signature and its own policy, runs the job, signs the result.
- **Protocol** (`src/protocol`): the contract between them: messages, error codes, the table of job states, sealing.
- **Pages** (`src/cli/*-page.html`): of the node, of who sends work and of a donor. `face.css` and `face.js` are what they share, and
  `look.ts` is the same face in a terminal; what is piped stays bare text.
- **Commands** (`src/cli`): `nectary` and its words. `src/runtime` has the real clock and random source; `src/testkit` the false ones.

## What does not bend

- **The node knows nothing of projects, tasks or code.** A job is instructions or a command, plus files; a result is a
  message and the files of `out/`. No "repo", "patch" or "test run" in the logic of node, donor or bridge.
- **Never a black box.** At any moment the queen can say what state a job is in, why, since when, and what it last printed.
  No job stays stuck, and none is silent.
- **At least once.** A dropped connection, a restarted node and a restarted donor are absorbed. Anything else may end the
  job `failed` with a clear reason, and the queen starts it again.
- **Every write is safe to repeat.** For each call you add, a test that sends it twice.
- **The donor decides for its machine.** Its policy is there and nobody else can widen it. Docker by default; `host` only if it says so.
- **Every error that leaves a function is a `NectaryError`** with a code of the closed list.
- **A job's state changes only through `transition`** of `src/protocol`.
- **No vendor SDK.** Agents are driven through their CLIs. A new dependency is asked for first.
- **Access is not trust.** The node says who may connect to it, and nothing else. Who works for whom is between a project and its
  donors, in a code the node never sees whole: nothing the node says may add a donor to a project, or a project to a donor.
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
