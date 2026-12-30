# An image for agent jobs in Docker

An agent job runs in Docker only when the policy of the worker, the machine that runs jobs, names an image that carries the agent's CLI,
and only when that CLI has its key in an env file (`--claude-env`, `--codex-env` and the like: [what each holds](agent-clis.md)). A Claude
subscription works too, with the token of `claude setup-token`, and so does a ChatGPT plan for Codex, with a login made for the
worker (see the end of both). Any other login runs on `host` only; the worker says so at start.

1. A `Dockerfile` with the CLIs you want, versions fixed:

   ```dockerfile
   FROM node:24
   RUN npm install -g @anthropic-ai/claude-code@2.1.355 @openai/codex@0.179.0 @moonshot-ai/kimi-code@2.8.1
   ```

   The others: `@google/gemini-cli@0.74.1`, `opencode-ai@1.19.6`, `@qwen-code/qwen-code@0.31.1`.

   Add the tools that most jobs need (git, a compiler): the container's disk is read-only while a job runs. What one job needs, it
   can bring by itself, as [a setup](general-image.md#what-a-job-installs-by-itself).

2. Build it and read its digest:

   ```sh
   docker build -t nectary-agents .
   docker images --digests nectary-agents
   ```

   No digest there: Docker is not using the containerd image store. Turn it on, or push the image to a registry.

3. In `policy.json`:

   ```json
   {
     "queens": { "<the queen's key>": { "kinds": ["agent"], "sandboxes": ["docker"], "agent_tools": ["Bash"] } },
     "adapters": ["claude"],
     "agent_images": { "claude": ["nectary-agents@sha256:<digest>"] }
   }
   ```

   Under `queens` is each queen, the machine that sends work, by her key. The other fields are as for any policy. `"Bash"` lets the agent run any command, which every CLI but claude requires.

4. Check the image with no account and no cost, from a clone of the repository:

   ```sh
   node test/drift/contained-drift.ts claude --image nectary-agents@sha256:<digest>
   ```

The key stays in the worker's process. The container gets a token that works only while its run lasts and only for
the provider in the env file. It reaches no other host but those in both the job's `needs.egress` and the policy's `egress`.

## With a Claude subscription

Run `claude setup-token`, and put its token in the env file (owner-only) as `CLAUDE_CODE_OAUTH_TOKEN=...`, with no
API key next to it.

This token does go into the container, where the job can read it. The worker opens `api.anthropic.com` for the job,
masks the token in its output, and looks for it (as it is, base64, hex, or a long piece) in the final message and in
`out/`. If it is there, nothing of the run is sent and the job fails with `secret_in_output`. An agent that sets out to
disguise the token can still get it out, more so if the job may reach other hosts: name only queens you trust.
