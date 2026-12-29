// What the services of a machine have in common, that of the one who sends work and that of the one who lends itself:
// where each keeps its files, how it is started so that it outlives the terminal, and its page on a fixed address.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync } from 'node:fs';
import { networkInterfaces, userInfo } from 'node:os';
import { join } from 'node:path';
import { Tickets, type LocalPage } from '../node/index.ts';
import { NectaryError, sha256Hex, toBase64Url, utf8 } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { writeJson } from './common.ts';

const MAX_LOG_BYTES = 1024 * 1024;
/** The longest path a socket can have, on the system that allows least. */
const MAX_SOCKET_PATH = 103;
const PORT_STEP = 10;
const PORTS = 10;

export interface Place {
  home: string;
  /** Of the service alone, in the home. */
  dir: string;
  socket: string;
  log: string;
  token: string;
  running: string;
}

/** `donor`: the folder of a worker of an older Nectary, for as long as that worker runs. */
export function placeIn(home: string, name: 'queen' | 'worker' | 'donor'): Place {
  const dir = join(home, name);
  const usual = join(dir, 'socket');
  // Room for the name it has while it is made.
  const socket = usual.length + 12 <= MAX_SOCKET_PATH ? usual : join(sharedFolder(), sha256Hex(utf8(dir)).slice(0, 16));
  return { home, dir, socket, log: join(dir, `${name}.log`), token: join(dir, 'page.json'), running: join(dir, 'running.json') };
}

/**
 * Where a socket goes when the home is too deep for one. Anybody may write in /tmp, so a folder that another user put
 * there first is refused here, before a command speaks to whatever listens in it as if it were this user's service.
 */
function sharedFolder(): string {
  const { uid } = userInfo();
  const path = join('/tmp', `nectary-${uid}`);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info !== undefined && (!info.isDirectory() || info.uid !== uid)) {
    throw new NectaryError('forbidden', `${path} is not a folder of this user, and the service of this machine would be reached through it: remove it, or use a shorter NECTARY_HOME`);
  }
  return path;
}

/** Whether a service can be reached here: not where a socket is not a file. */
export const hasSockets = (): boolean => process.platform !== 'win32';

/** The folder of the socket is its user's alone: whoever can open the socket can do what the key beside it does. */
export function ownFolder(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== userInfo().uid) throw new NectaryError('forbidden', `${path} is not a folder of this user: nothing is kept there`);
  if ((info.mode & 0o077) !== 0) chmodSync(path, 0o700);
}

/** Tells one state of the code on disk from another: a service that runs what was there before is replaced. */
export function codePrint(root = join(import.meta.dirname, '..')): string {
  const hash = createHash('sha256').update(root);
  for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
    const info = statSync(join(root, name));
    // When it was changed as the disk notes it: a package sets the other date to what it likes.
    if (info.isFile()) hash.update(`\0${name}\0${info.size}\0${info.ctimeMs}`);
  }
  return hash.digest('hex');
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => void systemClock.after(ms, resolve));

/** An agent's sandbox passes what it forbids on to what is started in it: a service born there could not reach the node for anybody else. */
export const inSandbox = (): boolean => ['SANDBOX_RUNTIME', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED'].some((name) => (process.env[name] ?? '') !== '');

export interface Launched {
  /** Why it is no more, once it is; null while it runs. */
  ended: () => string | null;
  /** The last line it wrote to its log since it was started. */
  said: () => string;
}

/** Starts `nectary <words>` on its own, so that it outlives the terminal it was first needed in, and what it says goes to its log. */
export function launch(place: Place, program: string, words: string[]): Launched {
  ownFolder(place.dir);
  if (existsSync(place.log) && statSync(place.log).size > MAX_LOG_BYTES) renameSync(place.log, `${place.log}.before`);
  const log = openSync(place.log, 'a', 0o600);
  const from = statSync(place.log).size;
  const env = { ...process.env, NECTARY_HOME: place.home };
  const command = [process.execPath, program, ...words];
  const [file, ...args] = endsAtLogout() ? [...ofTheUser(place, env), ...command] : command;
  let ended: string | null = null;
  const child: ChildProcess = spawn(file!, args, { cwd: place.home, detached: true, stdio: ['ignore', log, log], env });
  closeSync(log);
  child.once('error', (error) => (ended = error.message));
  child.once('exit', (code, signal) => (ended = `it ended with ${code ?? signal}`));
  child.unref();
  return { ended: () => ended, said: () => tail(place.log, from) };
}

/** True where the system ends all that a user left running once they log out: what is to stay is then left to their own systemd. */
function endsAtLogout(): boolean {
  if (process.platform !== 'linux' || (process.env.XDG_RUNTIME_DIR ?? '') === '') return false;
  const asked = spawnSync('busctl', ['get-property', 'org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager', 'KillUserProcesses'], { encoding: 'utf8', timeout: 3_000 });
  return asked.status === 0 && asked.stdout.trim() === 'b true';
}

/** `--wait`: how it ends is told to whoever started it. The variables go by name, so that no value is seen in the list of processes. */
const ofTheUser = ({ log, dir }: Place, env: NodeJS.ProcessEnv): string[] => [
  'systemd-run',
  '--user',
  '--quiet',
  '--collect',
  '--wait',
  `--unit=nectary-${sha256Hex(utf8(dir)).slice(0, 8)}-${process.pid}`,
  `--property=StandardOutput=append:${log}`,
  `--property=StandardError=append:${log}`,
  ...Object.keys(env).flatMap((name) => (/^[A-Za-z_]\w*$/.test(name) ? [`--setenv=${name}`] : [])),
];

/** What a person has to know of a service that was left running here; null when there is nothing. */
export const logoutNote = (): string | null =>
  endsAtLogout() && !existsSync(join('/var/lib/systemd/linger', userInfo().username)) ? 'this machine ends what you leave running when you log out of it; to have it stay: loginctl enable-linger' : null;

/** The last line written to the log since `from`. */
function tail(path: string, from: number): string {
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(4096);
    const start = Math.max(from, statSync(path).size - bytes.length);
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, start)).toString('utf8').trim().split('\n').at(-1) ?? '';
  } finally {
    closeSync(fd);
  }
}

export function readJson<T>(path: string, otherwise: T): T {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : otherwise;
}

/** `nectary try` gives the pages it starts one address that is good while it lasts. */
export const TRY_TICKET = 'NECTARY_TRY_TICKET';

export const ticketsHere = (): Tickets => new Tickets(systemClock, systemRandom, process.env[TRY_TICKET]);

/** The page's token, kept so that a browser let in once stays so. */
export function tokenIn(path: string): string {
  const { token } = readJson<{ token?: unknown }>(path, {});
  if (typeof token === 'string' && token.length >= 40) return token;
  const made = toBase64Url(systemRandom.bytes(32));
  writeJson(path, { token: made });
  return made;
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (thrown) {
    return (thrown as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** What that process was started as; empty when it is not known. */
export const commandOf = (pid: number): string => spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '';

/** What others may call this machine by: not the networks that Docker and virtual machines make inside it. */
export const networkAddresses = (): string[] =>
  Object.entries(networkInterfaces()).flatMap(([name, all]) => (/^(docker|br-|veth|virbr|bridge|vmnet|podman|cni)/.test(name) ? [] : (all ?? []).filter((one) => one.family === 'IPv4' && !one.internal).map((one) => one.address)));

export type Shown = { url: string } | { problem: string };

/**
 * Puts the page where it was told, or where it was the last time; the first time, at `usual` or the next that is free,
 * and there for good: the address a browser remembers does not move from then on.
 */
export async function showPage(page: LocalPage, kept: { page: string | undefined; where: string; keep: (page: string) => void }, usual: number): Promise<Shown> {
  if (kept.page === 'off') return { problem: `its page is off, in ${kept.where}` };
  const ports = kept.page === undefined ? Array.from({ length: PORTS }, (_, at) => usual + at * PORT_STEP) : [Number(/^127\.0\.0\.1:(\d{1,5})$/.exec(kept.page)?.[1] ?? NaN)];
  let shown: Shown = { problem: 'its page is not up yet' };
  for (const port of ports) {
    if (!Number.isInteger(port) || port > 65_535) return { problem: `"page" in ${kept.where} must be 127.0.0.1:<port> or off, not ${kept.page}` };
    try {
      const url = await page.listen(port);
      if (kept.page === undefined) kept.keep(`127.0.0.1:${port}`);
      return { url };
    } catch (thrown) {
      shown = { problem: `its page cannot be at 127.0.0.1:${port}: ${(thrown as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'another program is there' : String(thrown)}` };
    }
  }
  return shown;
}

/** Tries; the address is printed anyway. Only for a person: whatever reads it through a pipe opens it if it wants to. */
export function openBrowser(address: string): void {
  if (process.stdout.isTTY !== true) return;
  if (process.platform !== 'darwin' && (process.env.DISPLAY ?? '') === '' && (process.env.WAYLAND_DISPLAY ?? '') === '') return;
  const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [address], { stdio: 'ignore', detached: true });
  child.once('error', () => undefined);
  child.unref();
}
