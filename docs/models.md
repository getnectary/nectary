# The models of a donor

Without anything said, a donor takes a job for any model and passes the name on to the agent CLI. Said in `policy.json`,
the projects see the models in `workers`, a `start` that asks for one nobody has fails at once, and the donor refuses it too.
The names are those the CLI takes in its own `--model`. An edit to the policy is taken up without a restart.

One provider behind each CLI, the one the donor was started with (`--claude-env`, or the login of the machine):

```json
"adapters": ["claude"],
"models": { "claude": ["claude-sonnet-5-6", "claude-haiku-5-5"] }
```

Several behind the same CLI, each with its env file (`NAME=value` lines, only its owner may read it) and the models it serves:

```json
"adapters": ["claude"],
"providers": {
  "claude": [
    { "models": ["claude-sonnet-5-6"] },
    { "env": "deepseek.env", "models": ["deepseek-v4-pro", "deepseek-flash"] }
  ]
}
```

- The first model is the one a job that names none gets.
- `env` is a path from the folder of the policy. The entry without one, at most one, is the CLI as the donor was started. The
  files are read when the policy is: after changing only an env file, restart the donor or touch the policy.
- A provider that is rate limited, or not logged in, takes out its own models and no others: `paused` in `workers` says
  which and until when. A job for one of them goes back to the queue, for another donor that has it or for this one later.
- In Docker ([An image for agent jobs](agent-image.md)) a CLI runs only if every one of its providers can: a login that stays on
  the machine keeps the others out too. The donor says so at start.
- Which model really ran is the donor's word: nobody can check it.

A list of two models or more for one CLI needs the node and the bridges to be of the donor's version: one that knows a single
name for each CLI refuses a list. Keeping them together: [A newer version](install.md#a-newer-version).
