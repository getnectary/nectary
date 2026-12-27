# Recipe: a repository's tests on a worker

For a queen, the machine that sends work, that wants the whole suite run by a worker, a machine that runs jobs, and not by itself. A `command` job: the folder and its
dependencies go in, the reports come back in `out/`. The example is this repository (Node, pnpm, vitest); what is
particular to it is said.

With the MCP tools the same words are the fields of `start`: [Jobs from an agent](../mcp.md#start). Every flag used here:
[Jobs from a terminal](../sending-jobs.md).

## 1. Look at the worker first

`nectary jobs workers`: online, runs `command`, the machine (here `linux amd64`) and what its default image holds. That system
is the one the dependencies must be for, not yours.

## 2. The dependencies, for the worker's system

A worker lets a job reach only the hosts of its policy, and a package registry is often not one. So they go as an input.
In an empty folder, not in the repository:

```sh
cp <repo>/package.json <repo>/pnpm-lock.yaml <repo>/pnpm-workspace.yaml .
cat >> pnpm-workspace.yaml <<'END'

nodeLinker: hoisted
supportedArchitectures:
  os: [linux]
  cpu: [x64]
  libc: [glibc]
END
pnpm install --frozen-lockfile --ignore-scripts
```

- `hoisted`: an input keeps files and folders and **drops links**, and pnpm's usual layout is all links.
- `--ignore-scripts`: a script would build for this machine. A dependency that must compile itself is built in the job.
- `node_modules/.bin` is links too, so it does not arrive: the job calls each program by its file.
- The same folder does for every run until the lock file changes, and the worker keeps it: it is sent once.

Another tool, same idea: a folder of real files for the worker's system, checked against the lock file.

## 3. What runs there

`check.sh`. It writes whole reports to `out/`, prints a summary, and goes on after a failure so that one run tells all:

```sh
code=0
mv deps tree/node_modules
cd tree
node node_modules/typescript/bin/tsc --noEmit > ../out/types.txt 2>&1 || code=1
node node_modules/vitest/vitest.mjs run --reporter=dot --reporter=json --outputFile.json=../out/tests.json > ../out/tests.txt 2>&1 || code=1
grep -E "^ *(Test Files|Tests|Duration) |^ *FAIL " ../out/tests.txt | sort -u | head -40
exit $code
```

## 4. Send it

```sh
nectary jobs start --file <repo>=tree --file <deps>/node_modules=deps --file check.sh \
  --exclude .git --exclude node_modules --exclude .nectary --exclude .mcp.json --exclude settings.local.json \
  --needs '{"sandbox":"docker","resources":{"arch":"amd64","cpu":16,"memory_mb":16384},"max_wall_s":900,"stall_s":300}' \
  -- sh check.sh
```

- **What to leave out:** history (`.git`), your own dependencies, and whatever is of this machine or secret: keys, local
  settings, `.env`. `git status --short --ignored` lists the candidates. `--exclude` takes a name at any depth or a path,
  and counts for every folder passed: that is why the dependencies are sent under another name, `deps`.
- **What that breaks:** a test that reads a file left out fails there and passes here. Leave out the file, not its
  folder. In this repository, without `.claude/settings.json` the test of the core lock fails.
- A test that asks git something finds no history. A test that needs Docker finds none in the job.
- Files with uncommitted changes go as they are on the disk. To test a commit, send a clean clone.
- `start` says on stderr what it did not send, the links of `.bin` here.

## 5. Read what came back

`nectary jobs wait <job>` ends with 0 when every check passed and 1 when one did not. A suite that fails is a job that ends
`failed` with `command_exit_nonzero`: it did its work, and its files are there all the same.

```sh
nectary jobs result <job>                              # the summary, and each file with its hash
nectary jobs get <job> tests.txt --to <path>           # each failure in full
nectary jobs close <job>                               # once read
```

`tests.json` has every test with its state, for a program. Before believing a failure, run that test on your machine:
if it passes, look first at what was left out, then at the worker's system.

## Measured

One run, of this repository, from a Mac to a Linux worker of 20 cores, 16 asked for: 21.7 s in all on the worker, 439 ms of it
fetching inputs it mostly had already, 21.2 s running the types and the whole suite, all passed. The first run, with the
dependencies (58 MB) and two copies of the tree to test, took 3.8 s for its inputs. A job starts within seconds of being sent, or
when the one before it ends on a worker with one slot.
