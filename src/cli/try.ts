// `nectary try`: all of it in one place, to be looked at before anything is installed. A node, a queen and a
// worker, as the same processes they are anywhere else, and a job that went from one to the other. In a container it is
// one `docker run`; what it made goes with it.
//
// It is for a look and no more: the worker is beside the node and is its same user, so a job could read what the node
// keeps.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { printable } from '../bridge/index.ts';
import { NectaryError, toBase64Url } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { onSignal, writeJson } from './common.ts';
import { calledHere } from './install.ts';
import { depthOn, paint, paintLine, type Style } from './look.ts';
import { alive, networkAddresses, readJson, sleep, TRY_TICKET } from './service.ts';

/** Where the pages are in a container, side by side so that one flag of docker publishes the three. */
const PAGES = { queen: 7077, donor: 7078, node: 7079 };
const NODE_PORT = 7070;
const PORT_STEP = 10;
const START_MS = 20_000;
const COMMAND_MS = 60_000;
const LOOK_MS = 50;
/** What each of the three has to end by itself before it is made to: nothing of it is kept. */
const STOP_MS = 5_000;
/** Says that what is in a folder was made by this, and may go. */
const MARK = 'try.json';
const JOB = 'echo "Hello from $(uname -sm)."; echo "This was run by the worker, and only the queen that sent it can read it."; date > out/when.txt';

export interface TryOptions {
  /** What `nectary` is here. */
  program: string;
  /** The folder of the container it runs in; null on a machine as it is, where a folder is made and taken away. */
  contained: string | null;
}

export async function tryIt({ program, contained }: TryOptions): Promise<void> {
  const depth = depthOn(process.stdout);
  const say = (text = '', style?: Style): void => void process.stdout.write(`${paint(text, style, depth ?? 'none')}\n`);
  // With its mark in a log too, which is where a container without a terminal says it.
  const done = (text: string): void => void process.stdout.write(`${paintLine({ text: `  ${text}`, mark: 'good' }, depth ?? 'none')}\n`);

  const home = contained === null ? realpathSync(mkdtempSync(join(tmpdir(), 'nectary-try-'))) : emptied(contained);
  writeJson(join(home, MARK), { what: 'nectary try' });
  // One address lets a browser in for as long as this lasts: whoever tries it opens it in another one, or later.
  const ticket = toBase64Url(systemRandom.bytes(24));
  const env: NodeJS.ProcessEnv = { ...process.env, NECTARY_HOME: home, [TRY_TICKET]: ticket };
  // Whether commands go through the service is not for this one to choose: its page is what there is to see.
  delete env.NECTARY_QUEEN;
  const nectary = (...words: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(process.execPath, [program, ...words], { cwd: home, env, encoding: 'utf8', timeout: COMMAND_MS }, (error, stdout, stderr) =>
        error === null ? resolve(stdout) : reject(new NectaryError('unavailable', `nectary ${words[0]} ${words[1] ?? ''} failed: ${printable(stderr.trim() || error.message)}`)),
      );
    });

  let node: ChildProcess | null = null;
  let ending = false;
  const end = async (): Promise<void> => {
    if (ending) return;
    ending = true;
    // In a container all of it ends with this process.
    if (contained !== null) return;
    // Known before they are told to stop, which takes away the file that says it.
    const services = ['donor', 'queen'].map((name) => readJson<{ pid?: number }>(join(home, name, 'running.json'), {}).pid);
    await Promise.all([nectary('worker', 'stop'), nectary('queen', 'stop')].map((one) => one.catch(() => undefined)));
    node?.kill('SIGTERM');
    await Promise.all([...services, node?.pid].map(gone));
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  onSignal(end);

  try {
    say('nectary, all of it in one place, to have a look', 'title');
    say();
    const port = contained === null ? await freePort(NODE_PORT) : NODE_PORT;
    const pageOfNode = contained === null ? await freePort(PAGES.node) : PAGES.node;
    if (contained !== null) {
      for (const [name, at] of [['queen', PAGES.queen], ['donor', PAGES.donor]] as const) {
        mkdirSync(join(home, name), { recursive: true, mode: 0o700 });
        writeJson(join(home, name, `${name}.json`), { page: `127.0.0.1:${at}` });
      }
      for (const at of Object.values(PAGES)) passOn(at);
    }

    const log = openSync(join(home, 'node.log'), 'a', 0o600);
    node = spawn(process.execPath, [program, 'node', `--listen=127.0.0.1:${port}`, `--page=127.0.0.1:${pageOfNode}`, '--admitted-every-ms=200', '--plain'], { cwd: home, env, stdio: ['ignore', log, log] });
    closeSync(log);
    node.once('exit', () => {
      if (ending) return;
      process.stderr.write(`the node ended: ${lastLine(join(home, 'node.log'))}\n`);
      void end().finally(() => process.exit(1));
    });
    await until(() => existsSync(join(home, 'node', 'page.json')), 'the node does not start');
    done('a node, which hands jobs on and cannot read them');

    await nectary('connect', `http://127.0.0.1:${port}`, 'you', '--no-claude');
    done('a queen, the machine that sends work, called you');

    const code = /nectary1\.\S+/.exec(await nectary('invite', 'worker', 'helper'))?.[0];
    if (code === undefined) throw new NectaryError('internal', 'nectary invite worker printed no code');
    await nectary('join', code, '--host', '--no-start');
    onlyHere(join(home, 'donor', 'policy.json'));
    await nectary('worker', 'start');
    // So that it is known before the job that is to go there.
    await nectary('jobs', 'workers');
    done('a worker, the machine that runs jobs, called helper');

    const id = (await nectary('jobs', 'start', '--', 'sh', '-c', JOB)).trim();
    await nectary('jobs', 'wait', id, '--max-s', '30');
    done('a job, sent by the one and done by the other');

    const ofQueen = pageOf(await nectary('queen', 'status', '--json'), ticket);
    const ofDonor = pageOf(await nectary('worker', 'status', '--json'), ticket);
    const { url } = readJson<{ url?: string }>(join(home, 'node', 'page.json'), {});
    const jobs = contained === null ? `NECTARY_HOME=${home} ${calledHere(program)} jobs` : `docker exec ${hostname()} nectary jobs`;
    say();
    say('See it in a browser of this machine', 'section');
    say(`  the job, what it printed, its file   ${ofQueen}`);
    say(`  the worker that did it               ${ofDonor}`);
    say(`  the node between the two             ${url}/#${ticket}`);
    say();
    say('Go on', 'section');
    say(`  another job                          ${jobs} start -- sh -c 'uname -a; date'`);
    say(`  one that has to ask first            ${jobs} start --needs '{"egress":["example.org"]}' -- echo let`);
    say('                                       it waits until you say yes on the page of the worker that did the first');
    say();
    say('Ctrl-C ends it, and nothing is kept. It is to look at, not to work with: here the jobs run beside the node, as its same user.', 'dim');
    say('For real, on machines of your own: https://github.com/getnectary/nectary', 'dim');
  } catch (thrown) {
    process.stderr.write(`${thrown instanceof Error ? thrown.message : String(thrown)}\n`);
    await end();
    process.exit(1);
  }
}

/** Its jobs run as processes here and never in Docker, where there may be one: a look downloads no image and leaves none. */
function onlyHere(path: string): void {
  const policy = readJson<{ projects?: Record<string, object> }>(path, {});
  const projects = Object.fromEntries(Object.entries(policy.projects ?? {}).map(([id, project]) => [id, { ...project, sandboxes: ['host'] }]));
  writeJson(path, { ...policy, projects, general_image: false });
}

/** The folder of a container with nothing in it: what another one of these left goes, and anything else stays. */
function emptied(home: string): string {
  const inside = readdirSync(home);
  if (inside.length > 0 && !inside.includes(MARK)) throw new NectaryError('state_conflict', `${home} has something of a node already: nectary try is for a container with no volume`);
  for (const name of inside) rmSync(join(home, name), { recursive: true, force: true });
  return home;
}

function pageOf(status: string, ticket: string): string {
  const { page } = JSON.parse(status) as { page?: { url?: string; problem?: string } };
  return page?.url === undefined ? (page?.problem ?? 'not up') : `${page.url}/#${ticket}`;
}

/** What docker publishes comes in by the network of the container, and the pages are on its loopback: from one to the other, same port. */
function passOn(port: number): void {
  for (const address of networkAddresses()) {
    const server = createServer((from) => {
      const to = connect(port, '127.0.0.1');
      from.pipe(to).pipe(from);
      for (const one of [from, to]) one.on('error', () => (from.destroy(), to.destroy()));
    });
    server.on('error', (error) => process.stderr.write(`port ${port} is not passed on: ${error.message}\n`));
    server.listen(port, address);
  }
}

async function freePort(from: number): Promise<number> {
  for (let port = from; port < from + 20 * PORT_STEP; port += PORT_STEP) {
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new NectaryError('unavailable', `no port free from ${from} on`);
}

/** Waits until a process has ended: while it lives it may write again in the folder that is about to go. */
async function gone(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  for (const over = systemClock.nowMs() + STOP_MS; alive(pid); await sleep(LOOK_MS)) {
    if (systemClock.nowMs() <= over) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // It ended by itself meanwhile.
    }
  }
}

async function until(is: () => boolean, otherwise: string): Promise<void> {
  for (const over = systemClock.nowMs() + START_MS; !is(); await sleep(LOOK_MS)) if (systemClock.nowMs() > over) throw new NectaryError('unavailable', otherwise);
}

const lastLine = (path: string): string => printable(readFileSync(path, 'utf8').trim().split('\n').at(-1) ?? '');
