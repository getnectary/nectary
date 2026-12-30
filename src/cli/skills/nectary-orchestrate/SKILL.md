---
name: nectary-orchestrate
description: Split a task of this repository into pieces and have agents on Nectary workers do them at once, then review and apply what comes back, and tell the person every place where Nectary got in the way. Use when the person asks to orchestrate, to spread work over the workers, or to do a large task with remote agents, and whenever a task has two or more pieces that touch different files. Triggers - "orquesta esto", "repártelo entre los agentes", "hazlo con los workers", "usa nectary para esto", "orchestrate". Not for one remote agent alone (nectary-agent) nor for a build or a test run alone (a command job).
---

# Work spread over Nectary workers

A worker is a machine that runs jobs for this one, the queen, which sends them.

You stay the one who decides and who answers to the person: you split, send, read, apply and check. The agents there do pieces.
Each job is prepared, written and taken back as `nectary-agent` says: read that skill first, and do not repeat it here.

Two ends: the task done well, and **Nectary's faults said** (section 6), since nobody mends what nobody was told of.

## 1. Is it worth spreading?

Yes when the task has two or more pieces that stand alone: each can be said in a few lines, touches files no other piece
touches, and can be checked by itself. No when the pieces depend on each other's result, when the task is small, or when
most of the work is understanding the code: then do it here, or send one agent.

A piece that needs something only this machine has (MCP, a device, a login) stays here.

## 2. See what there is

`workers`, once. For each worker: `kinds`, `adapters` and `models`, `free_slots`, `egress`, `agent_tools`, `context`.

- A model of the same provider as this session: for pieces that need judgement.
- A model of another provider (DeepSeek, a local one): for mechanical pieces with a clear check. **This repository's code goes to
  that provider.** The first time in a repository, ask the person whether it may; write the answer in its notes for
  agents (`AGENTS.md` or `CLAUDE.md`) so that it is asked once.
- A worker that only runs `command`: builds and tests, as command jobs. No agent is needed to run a command.
- Network: a piece reaches only the hosts that are both in the worker's `egress` and in the job's `needs.egress`. An agent
  cannot ask for one in the middle of its work, so decide before sending: which hosts will installing and testing need (a
  package registry, say)? Name them in `needs.egress`, and a folder in `needs.caches` so that they are fetched once. A host
  the worker does not give: say so to the person before sending, send what is needed as files, or ask the agent only to
  edit and run the tests here or in a command job. Tests that start containers: `needs.docker` and the registry's
  hosts, all of them: Docker Hub is `registry-1.docker.io`, `auth.docker.io`, `production.cloudflare.docker.com` and
  `production.cloudfront.docker.com`, and with one missing no image is pulled (`nectary-agent` says the rest). An agent that came back without testing for lack of a host is an entry
  for section 6. A program its image lacks: `needs.setup` installs it before the agent starts (`nectary-agent` says how).

As many pieces at once as there are free slots. The rest wait in the queue; that is fine.

## 3. Split and say it

Tell the person the split before sending anything: each piece in a line, which worker or model, which files it may touch,
and how it will be checked. One line each. Then send; do not wait for a yes unless something is in doubt (code to another
provider, a secret, a piece that may clash with another).

Rules of the split:

- No two pieces on the same file. A file both need: one piece does it, the other comes after and gets the result.
- Each piece says its limits ("touch only ...") and its "done when", and asks for the time and the size of `out/` it needs: what `workers`
  shows is the most it may ask for, not what it gets.
- All pieces start from the same tree: make the clean copy once and send it to all.

## 4. Send and follow

- One `start` for each piece, with a `request_id` that names the piece in its first 8 characters. `context` with the
  repository's rules, the same for all.
- Follow all of them without holding the turn: one `wait` for each, which is enough where the client keeps MCP tasks; where it
  answers `settled: false`, `nectary jobs wait <job>` in a background shell for each. Tell the person the job ids once.
- While they run, do your own piece, if there is one.
- A job that waits more than a minute: `status` says for what. If it is something a person has to allow (a host, a setup, an
  image), tell them which job, which worker and what it asks; do not work around it.

## 5. Take back, in order

1. As each ends: `result`, get the patch to disk, read it whole, `git apply --check`.
2. Apply them one at a time, and run the repository's checks after each: a failure then has one cause.
3. A piece that is wrong or incomplete: `send` on the same job with what is wrong, as evidence (the failing line), not as
   a wish. Twice at most; then do it here.
4. Two patches that clash: apply the first, and `send` the second agent the new state of the files that clashed.
5. `close` each job when you have what you need.

At the end, tell the person: each piece, who did it, how it was checked here, what you corrected, and what is not checked.

## 6. Say where Nectary got in the way

Nectary has no telemetry: its people know of a fault only if somebody says so. Every time one of these happens, note it at
once, before going on, and then go on:

- a job waits, fails or is refused and `status` does not say why in words you could act on;
- output or a file is missing, cut or late (`logs`, `result`, `get`);
- you had to find something out by trying, or by reading Nectary's code or docs for more than a moment;
- a step had to be done by hand that a command should have done;
- a message of Nectary is wrong, unclear or says something that is not so;
- what a worker said it could do and what it did differ;
- a patch could not be made, sent back or applied for a reason that is not the agent's work;
- anything slower than it had any reason to be, with the times.

Not these: a mistake in the agent's work, a mistake of yours in the split or in what a job asked for, a fault of this repository's code.

**Where:** the file the person's own notes name for Nectary's faults (their `CLAUDE.md`, or the repository's notes for agents),
appended and never committed unless they say so. None named: keep the entries and give them in your last message, and offer
to open an issue with them in Nectary's repository. Open none unasked: an issue is public.

**How**, one entry each, in English, plain words, no fix proposed:

```
- (YYYY-MM-DD, <repository>, job <first 8 of the id>, worker <name>) <what I did>. Expected: <what>. Got: <what>.
  Evidence: `<the line of status, logs or the error, as it was>`.
```

No job? Leave that part out. The same fault again: add ", again" and the new job id to the entry that is there; no new one.
Say nothing of secrets, nor of this repository's code beyond a file name.

In your last message to the person, list the entries, one line each.
