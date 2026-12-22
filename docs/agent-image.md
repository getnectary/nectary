# An image for agent jobs in Docker

An agent job runs in Docker only when the donor's policy names an image that carries the agent's CLI,
and only when that CLI has its key in an env file (`--claude-env`, `--codex-env`, `--kimi-env`). A CLI
that uses its own login runs on `host` only; the donor says so at start.

1. A `Dockerfile` with the CLIs you want, versions fixed:

   ```dockerfile
   FROM node:24
   RUN npm install -g @anthropic-ai/claude-code@2.1.355 @openai/codex@0.179.0 @moonshot-ai/kimi-code@2.8.1
   ```

   Add the tools the jobs need (git, a compiler): the container's disk is read-only while a job runs.

2. Build it and read its digest:

   ```sh
   docker build -t nectary-agents .
   docker images --digests nectary-agents
   ```

   No digest there: Docker is not using the containerd image store. Turn it on, or push the image to a registry.

3. In `policy.json`:

   ```json
   {
     "projects": { "<project id>": { "kinds": ["agent"], "sandboxes": ["docker"], "agent_tools": ["Bash"] } },
     "adapters": ["claude"],
     "agent_images": { "claude": ["nectary-agents@sha256:<digest>"] }
   }
   ```

   The other fields are as for any policy. `"Bash"` lets the agent run any command, which kimi and codex require.

4. Check the image with no account and no cost:

   ```sh
   node test/drift/contained-drift.ts claude --image nectary-agents@sha256:<digest>
   ```

The key stays in the donor's process. The container gets a token that works only while its run lasts and only for
the provider in the env file. It reaches no other host but those in both the job's `needs.egress` and the policy's `egress`.
