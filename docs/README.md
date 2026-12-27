# Nectary: the documentation

What Nectary is, and how to have it working in ten minutes: [the README](../README.md). These pages are the rest.

Three words run through all of them. Queen: the machine that sends work. Worker: a machine that runs jobs, and decides for itself
what they may do there. Node: the program between them, which keeps jobs and results and cannot read them.

## Start

- [Concepts](concepts.md): the words used everywhere, the pieces, the states of a job, and what "at least once" means for you.
- [Install](install.md): every way to put Nectary on a machine, what it writes and where, how to take it out, how to upgrade.
- [Several machines](office.md): one node, its queens and its workers; the lines that join them.
- [Trouble](troubleshooting.md): what you see, why, and what to do.
- [Questions](faq.md): Windows, tunnels, cost, how it differs from a CI runner or SSH.

## Sending work

- [Jobs from a terminal](sending-jobs.md): `nectary jobs`, word by word; what a job may ask for; files in and results out.
- [Jobs from an agent](mcp.md): the MCP tools, their fields and answers, and how to give them to Claude Code or another client.
- [A toolchain as an input](toolchains.md): a compiler or a JDK that the job brings with it.

## A worker

- [The worker and its policy](policy.md): what it allows and to whom, field by field; saying yes to a job that asks for more.
- [The general image](general-image.md): what a command job finds in Docker, images that a job names, and setups.
- [The agent CLIs](agent-clis.md): which a worker can give its jobs, what each needs in its env file, and what is untried.
- [An image for agent jobs](agent-image.md): an agent CLI in a container, in place of directly on the machine.
- [The models of a worker](models.md): which models it offers, and several providers behind one agent CLI.

## Running a node

- [The node in a container](node-image.md): run it, put it behind a proxy, build the image, move to a newer one.
- [Which certificate a node uses](own-certificate.md): its own, that of a proxy, or one you give it.
- [Several machines](office.md#running-the-node): the page of the node, which is the one panel, and its commands; two nodes on one machine.

## Reference

- [Security](security.md): who holds which key, what each party sees and can do, what is defended and what is not, how to report a hole.
- [Concepts](concepts.md#the-states-of-a-job): the states of a job and the reasons a job ends with.
- `nectary --help`, `nectary jobs --help`, `nectary node --help` and `nectary worker --help` list every word and flag.

## Recipes

- [A long build on another machine](recipes/long-build.md)
- [A repository's tests on a worker](recipes/project-tests.md)
