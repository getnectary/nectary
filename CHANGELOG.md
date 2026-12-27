# Changes

What changes for whoever uses Nectary, newest first. The versions are those of the package `@getnectary/cli` and of the image
`ghcr.io/getnectary/nectary`; they follow [semantic versioning](https://semver.org), and before 1.0 a minor version may break
something, which is said here when it does.

A node, a worker and a queen may be of different versions. When two do not understand each other, the one that
asks is told to update, and says so.

## Next

- Two words changed in all that a person reads: the pages, the commands, the MCP tools, the skills, the errors and the docs. The machine
  that sends work, known by the key that signs it, is a **queen**, where some texts said "project"; a machine that runs jobs is a
  **worker**, where they said "donor". Node, bridge, job and result are as they were. A worker still decides for its machine: nothing of
  its policy, nor of its owner's yes, is another.
- The commands say it too: `nectary worker` with all its words, `nectary invite worker`, and `--worker` for the node, `bridge` and `jobs`.
  `nectary donor`, `nectary invite donor` and `--donor` are still understood and do the same.
- What programs read keeps its names, so nothing has to be moved or edited: the files (`project.key`, `donor.key`, `~/.nectary/donor`,
  `policy.json` and its `"projects"`), the fields of `--json` and of the MCP tools (`donor`, `project`, `donor_said`), `--project`, and
  the codes of errors and reasons.
- The page of the node is the one panel: the jobs of every queen by what a node knows of them, the workers and what each is busy with,
  the queens, and who may connect.
- `nectary top` shows a queen in her terminal, and `nectary worker top` a worker in its own, both kept up to date and with keys: read what
  a job prints, stop it, invite a worker, say yes to a job that waits. In a pipe they say it once. The copy that a line installs has
  them too: it carries what draws them, and is 1.5 MB instead of 0.6.
- The three pages are in Spanish too. They follow the language of the browser, and a word at the top changes it.
- Nectary has a new mark, a bee in a cell, and its colours: honey, cyan for what runs, pink for what waits. The pages and the terminal
  share them.
- `nectary try` ends once its node, its queen and its worker have, so that none is left running nor writes again in its folder.

## 0.1.0

- A job that an agent waits for is a row of its own in `/tasks` of Claude Code (2.1.304 or later, in a terminal), with its name and
  how it goes, and the agent hears when it ends: one call of `wait`, and no `nectary jobs wait` in a background shell. Stopping the
  row does not stop the job. The bridge speaks MCP `2026-07-28` for it, with the tasks extension; any other client is served as before.
- A job that asks for more time than a donor allows, or to send back more, is no longer handed to it to be refused: it waits, and
  `status` says which donor, which limit and by how much. `workers` says each donor's limits before any job is started. Where a donor
  did refuse a job, `status` says why. An older donor says no limits, and an older `nectary` on the machine that sends work does not
  read the new reason: update both with the node.
- An agent job that fails (its provider's usage limit, its memory, its time) keeps its folder on the donor, as one that ends well does:
  `nectary jobs send` goes on in it, and `status` says where it is kept and until about when. The folder goes when the job is closed
  or stopped, or after the donor's `keep_idle_ms`. The node, the donor and the machine that sends work must all be of this version.
- The line that sets a machine up to send work gives Claude Code two skills with the tools, `nectary-agent` and
  `nectary-orchestrate`: how to prepare a job for an agent elsewhere, follow it and take back its work. One you change is kept.
- A job's tests reach the containers they start: Java libraries that read the proxy's settings by themselves were sent through
  the proxy for `localhost`, and with a Docker of its own for the addresses of its containers, and were refused there.
- A donor can lend three more agent CLIs: Gemini CLI (`gemini`), OpenCode (`opencode`) and Qwen Code (`qwen`). Like Codex and Kimi
  they run any command, so lending one takes `--any-command`. Gemini CLI has not run with a real account yet:
  [docs/agent-clis.md](docs/agent-clis.md) says what each needs and what is untried.
- Node 24 or newer, where it was 22.18: on Node 22 every command printed a warning of the SQLite that Node brings.
- A job may ask for a Docker of its own, `needs.docker`, and then starts containers as on any machine: `docker compose up` for
  the database its tests need. A donor gives it only to the projects whose entry in its policy says `docker`, since the daemon
  runs privileged; `workers` says which donors do.
- A donor among people who trust each other has one switch, `"auto": true` in its policy or `--auto` when it is lent: every queen
  it works for gets what her jobs ask for (any image, setup, host and command, and a Docker of their own) with nothing to write
  for each. Which queens, which kinds of job and what the machine has to give stay as its owner wrote them.
- A machine that lends itself no longer goes to sleep by itself with a job running: the donor keeps it awake until the job ends,
  on Linux and on a Mac. `"stay_awake": false` in its policy lets it sleep.
- A job may name folders to find again, `needs.caches`: a donor keeps them for the project and mounts them in the next job, so
  a build does not download and compile everything each time. `workers` says which donors do, and `job_cache_bytes` in a donor's
  policy says how much they may take.
- The line that sets up a machine names its script by its SHA-256, and runs it only if that is what the node gave. The line of
  a machine that lends itself carries the program of the machine that sends work, so the node in between cannot hand out another.
- A public line, `curl -fsSL https://<address>/install.sh | sh`, puts Nectary on a machine with no node and no invitation, and with
  `-s -- connect <node>` after it connects it too. `scripts/release.mjs` makes the files that such an address serves.

- The first public version: the node with its page, machines that send work and machines that lend themselves, joined by a pasted
  line; jobs that are a command in a container or a task for an agent CLI; sealed and signed between who sends and who runs.
