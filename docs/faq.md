# Questions

The words in the answers: a queen is the machine that sends work, a worker is a machine that runs jobs, and the node is the program
between them.

**Is there a hosted service?**
No. There is no service of ours and no account. The node is a program you run, on your machine or on a server of yours, and the
machines that join it are yours or those of people you let in.

**What does it cost?**
Nothing. It is free software under the [Apache-2.0](../LICENSE) licence. What a job uses is the worker's: its electricity, and for an
agent job the login or the key of whoever owns that machine.

**Is there telemetry?**
None. The program calls the node you gave it, the hosts a job is allowed, and the provider of an agent CLI. The line of a page
may fetch a Node from `nodejs.org`, once. Nothing is sent to us, so the only way we know that you use it, or where you got stuck,
is that you say so: open an issue.

**Can the node read my code?**
No. Instructions, commands, files, their names, output and results are sealed between you and the workers you accepted, and the
node holds no key that opens them. It does see who works for whom, when, how long, how big, which agent CLI, the image, the setup
script, the resources and hosts a job asks for, and how it ended. The table is in [Security](security.md#what-each-party-sees).
The worker that runs a job does read it: sealing keeps the node out, not the machine that does the work.

**Does it work on Windows?**
Nobody has tried. The code allows for part of it: with no service there, each command works by itself, a worker runs only in a
terminal that stays open, and the queen has neither a page nor `nectary top`. The line of a page is a shell script. See
[Install](install.md#windows). If you try it, say how it went.

**Can the node be reached through a tunnel, such as cloudflared or ngrok?**
Nobody has tried. What should hold: the tunnel is a proxy that speaks TLS, so the node runs with
`--behind-proxy --public-url https://<the tunnel's name>`, and the tunnel has to pass the whole address on and cut no answer that
takes less than a minute
([The node in a container](node-image.md#behind-something-that-speaks-tls)). Whoever runs the tunnel then stands between the
machines and the node, and sees what the node sees.

**Do the machines have to be on the same network?**
No. Every machine connects out to the node, over HTTPS, and nothing connects to a queen or to a worker. So only the node has to be
reachable by the others: a worker behind a router needs no open port.

**How many machines can one node take?**
A handful is what has been used. Nothing was measured beyond that. The node has limits of its own (calls a minute, connections,
jobs and bytes for a queen), made so that one machine cannot fill it, not for a size somebody tested.

**Does my laptop have to stay open while a job runs?**
No. Once `start` has answered, the job is at the node and then at a worker. Close the laptop, and ask later with `status`, `wait` or
`nectary top`. The node and the worker have to stay awake.

**How is it different from a CI runner?**
A CI runner is tied to a repository and to events in it, and its work is described in the service's own format. A Nectary job is
tied to nothing: a command or a task, with files, sent now from where you work, by you or by your agent, with the result back in your
hands. There is no pipeline, no trigger, no web service that holds your code. And a runner trusts its server; a worker checks each
job against a signature and its own policy, and the server in the middle reads nothing.

**How is it different from SSH to the other machine?**
With SSH you, or your agent, hold a shell on that machine, with all that its user can do, and the work dies with the connection
unless you arrange otherwise. A worker gives a job a container with no network and what its owner chose to lend, takes no login
from you, and goes on with your laptop closed. The owner of a machine can lend it without giving anybody an account on it. If you
own both machines and want a shell, SSH is simpler.

**Which agents can run a job?**
The CLIs of Claude Code, Codex, Kimi, Gemini, OpenCode and Qwen Code ([which, and how each is set up](agent-clis.md)), driven as you would from a terminal. No vendor SDK is used. A command job needs no model
at all.

**May I lend the login of my agent CLI, or a subscription?**
What a login may be used for is between its owner and the provider: read their terms. Nectary only drives the CLI on the machine
where it is logged in, for the queens that machine's owner named. The login stays on that machine; for the one case where a token
goes into a container, see [An image for agent jobs](agent-image.md#with-a-claude-subscription).

**Can I use a local model, or my own provider?**
Yes, as far as the agent CLI can: a worker gives the CLI an env file with the variables that take it elsewhere, and may list
several providers behind one CLI ([The models of a worker](models.md)).

**Is Docker required?**
On the machine of the node, no: `npm install -g @getnectary/cli` and `nectary node`. On a worker, for jobs in a container, yes.
Without it a worker can only run jobs directly on the machine, which its owner has to ask for with `--host`.

**Does the agent on a worker see my `CLAUDE.md` or my skills?**
Only those you pass. An agent job loads no rules and no skills by itself, not even those among its files; what it is to work by
goes in its context ([Jobs from a terminal](sending-jobs.md#start)).

**Does a result change my code?**
No. A result is a message and files. Nothing is applied by itself: you, or your agent, decide what to do with what came back.

**Is it safe to let somebody I do not know use my node?**
No. See [Who it is not for](../README.md#who-it-is-not-for) and [Security](security.md).
