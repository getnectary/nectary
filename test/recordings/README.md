# Recordings of agent CLIs

- `claude/`: see its own README.
- `kimi/`: Kimi Code 2.8.1. `codex/`: codex-cli 0.179.0.

The `kimi` and `codex` files are what the real CLIs printed on 2026-12-22, run with an empty home
and no account, against a scripted model provider on 127.0.0.1. So the shape of the stream and the
words of the CLI are real; the model's words, its name and the token counts are not. The path of
the log file was changed in the `stderr` ones. `kimi/rate-limited.jsonl` stops where the CLI was
stopped, after its seventh failed try of ten.

Not captured, because it takes a real account: a subscription's own limit messages.

To check the installed CLIs against the adapters, logged in, outside `pnpm check`:

    node test/drift/agent-drift.ts kimi
    node test/drift/agent-drift.ts codex
