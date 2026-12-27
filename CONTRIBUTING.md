# Contributing

Nectary is one person's work, kept small on purpose. Help is welcome, and the most useful kind costs no code: say where you got
stuck setting it up, or what a job did that you did not expect. There is no telemetry, so an issue is the only way it is known.

## Before you write code

- **Ask first for anything bigger than a fix.** Open an issue and say what you were trying to do. A change that works may still be
  turned down for what it would cost to keep.
- **Read [AGENTS.md](AGENTS.md).** It is short, and it is the rules of the code for people and for agents alike: what each piece is,
  and what does not bend.
- **Know what is out of reach for now:** a hosted service, billing, workers (the machines that run jobs) of strangers, anything that makes the node understand
  what a job is about, a vendor's SDK, and how a node is deployed.
- **A new dependency is asked for first.** There is one at run time, and that is meant.

A security hole does not go in an issue: [SECURITY.md](SECURITY.md).

## Working on it

You need Node 24 or newer and pnpm. Docker is not needed for the tests.

```sh
pnpm install
pnpm check                          # types and tests: no network, no real model, no account
node src/cli/nectary.ts --help      # runs from the source, with no build
node src/cli/nectary.ts try         # all of it on this machine, to see a change with your eyes
```

One test file while you work: `pnpm vitest run test/node/door.test.ts`.

## What a change needs

- **Tests that give the same result every time.** Scripted agents, a virtual clock and seeds, from `src/testkit`. No `sleep`, no
  `Date.now` or random source outside `src/runtime`, no network.
- **Every write is safe to repeat.** For each call you add, a test that sends it twice.
- **Every error that leaves a function is a `NectaryError`** with a code of the closed list in `src/protocol`.
- **A job's state changes only through `transition`** of `src/protocol`.
- **Comments say why, not what, and tell no history.** What it was before belongs in the commit.
- **The words of the README.** What a person reads on a page, in a terminal or in the docs is plain and short, and uses the same word
  for the same thing every time: [docs/concepts.md](docs/concepts.md) has them.
- **The docs follow.** If a command, a flag or a page changes, so do the README and `docs/` in the same pull request.

## The core is locked

The files that everything else stands on — the protocol, the clock and random source, the tests that hold the architecture, and the
settings of the build — are listed in `scripts/core-lock.mjs`, and `core.lock` has their hashes. If one changes, `pnpm check` fails
and the hook in `.githooks` blocks the commit.

That is not a wall against you. It makes a change to the contract a thing that is decided, and not one that slips in with something
else. To change a locked file:

1. Say in an issue, or in the pull request, what has to change and why.
2. Send the change without touching `core.lock`. Its check will fail; that is expected.
3. The maintainer reviews it and locks it again.

Do not update the lock yourself, skip the hook, or set `NECTARY_OWNER`. The same goes for an agent working for you:
`.claude/settings.json` keeps Claude Code out of those files for that reason.

## Commits and pull requests

- One thing in each pull request. Say what it does and why, and how you tried it.
- The first line of a commit says what it does, in the imperative: "Keep the general image of each worker when a machine has several".
- By sending a change you agree that it goes under the [Apache-2.0 licence](LICENSE) of Nectary.
- Be kind: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## With an agent

Much of Nectary was written with coding agents, and you may use yours. You answer for what it writes: read it, run it, and send
only what you understand. `AGENTS.md` is loaded by most of them by itself.
