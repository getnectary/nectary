# Claude Code stream recordings

What `claude -p --output-format stream-json --verbose` prints, one event per line, for the
adapter tests (`test/donor/claude.test.ts`). Nothing in `pnpm check` runs the real CLI.

**These files were written by hand** from the documented stream format (Claude Code 2.1), not
captured: the agent that built task 17 did not spend the owner's subscription on them. Replace them
with real captures by running, with a logged-in `claude` on PATH:

    node test/drift/claude-drift.ts --record

It runs the CLI on a tiny job in a temporary folder and writes `real-done.jsonl` here. Without
`--record` it only checks that the real output still reads as the adapter expects, and fails when
it does not (run it on a schedule, outside `pnpm check`).

- `done.jsonl`: a turn that reads `notes.md` and writes `out/summary.md`.
- `followup.jsonl`: the same session resumed for a second turn.
- `not-logged-in.jsonl`, `rate-limited.jsonl`: the result is an error, and its words say why.
- `weekly-limit.jsonl`: the account hit its weekly limit. Hand-written too, but its words are the
  real CLI's (2.1.354, from the owner's drift run of 2026-12-21, which only printed the text).
- `max-turns.jsonl`: the turn ran out of turns (`error_max_turns`), with no result text.
