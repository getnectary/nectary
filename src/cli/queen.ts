// The service of a machine that sends work, seen from its commands: where it is, how one is started when none runs
// or when the one that runs is of other code, and what `nectary queen` does with it. Nobody has to start it: the
// first command that needs it does, and it stays for the next.
//
// It takes its place whole or not at all. The socket is made beside its name and renamed over it, so whoever comes
// last is the one that answers; one that finds itself without its name lets go and ends. No lock is needed, and none
// can be left behind.

import { chmodSync, existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { duration, type BridgeCalls } from '../bridge/index.ts';
import { NectaryError } from '../protocol/index.ts';
import { hello, Queens, QueenClient, QueenService, retire, ticketFor, type Hello } from '../queen/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { fail, failUsage, onCrash, onSignal, writeJson } from './common.ts';
import { linesOf } from './lend-line.ts';
import { done, next, tell as say } from './look.ts';
import { placesOf } from './places.ts';
import { takeUpQueen } from './old-names.ts';
import { CONFIG } from './queen-dir.ts';
import { openBridge } from './queen-bridge.ts';
import { queenPage } from './queen-page.ts';
import { forOthers, sharedQueen } from './setup.ts';
import { alive, codePrint, commandOf, hasSockets, inSandbox, launch, openBrowser, ownFolder, placeIn, readJson, showPage, sleep, ticketsHere, tokenIn, type Place } from './service.ts';

/** Where its page is unless something else is there the first time: then the next one that is free, for good. */
const PAGE_PORT = 7077;
const START_MS = 20_000;
const LOOK_MS = 25;
/** How often a service looks whether it is still the one, and tries again for its page. */
const WATCH_MS = 2_000;
/** What a service that was replaced still has going gets this long. */
const DRAIN_MS = 10 * 60_000;

/** What it was told to keep, and what it noted: the address of its page, its queens. */
const settingsOf = ({ dir }: Place): string => join(dir, 'queen.json');
const queensOf = ({ dir }: Place): string => join(dir, 'queens.json');

// ---- from the commands ---------------------------------------------------------------------------

/** The socket of the service of `home`, running the code that is on disk now. `program`: what `nectary` is. */
export async function reach(home: string, program: string): Promise<string> {
  const place = placeIn(home, 'queen');
  const print = codePrint();
  const there = await hello(place.socket);
  if (there?.print === print) return place.socket;
  if (inSandbox()) throw new NectaryError('unavailable', 'its service does not run, and one started from inside a sandbox would be held in it');
  if (there !== null) await retire(place.socket);
  await startService(place, program);
  return place.socket;
}

async function startService(place: Place, program: string): Promise<void> {
  const child = launch(place, program, ['queen', 'run']);
  for (let waited = 0; waited < START_MS; waited += LOOK_MS) {
    if ((await hello(place.socket)) !== null) return;
    if (child.ended() !== null) break;
    await sleep(LOOK_MS);
  }
  // One started at the same moment by another command may be the one that stayed.
  if ((await hello(place.socket)) !== null) return;
  const said = child.said();
  throw new NectaryError('unavailable', `its service did not start: ${child.ended() ?? `no answer in ${START_MS / 1000} s`}${said === '' ? '' : `: ${said}`}`);
}

export interface ThroughService {
  bridge: BridgeCalls;
  queen: string;
  own: string[];
}

/** Whether commands go through a service here: not where a socket is not a file, nor when told otherwise. */
export const hasService = (): boolean => hasSockets() && process.env.NECTARY_QUEEN !== 'off';

/** The queen in `dir`, through the service; null, saying why, when there can be none and the command does it all itself. */
export async function throughService(dir: string, home: string, program: string): Promise<ThroughService | null> {
  const say = (line: string): void => void process.stderr.write(`${line}\n`);
  try {
    await reach(home, program);
  } catch (thrown) {
    say(`nectary works by itself this time, ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    return null;
  }
  const bridge = new QueenClient({ queen: dir, reach: () => reach(home, program), random: systemRandom, say });
  const { id, own } = await bridge.queen();
  return { bridge, queen: id, own };
}

/** What `jobs` and `bridge` use of the service, when `nectary` runs them. */
export interface Service {
  open(dir: string): Promise<ThroughService | null>;
  /** The same, but only of one that runs already: for what is not worth starting one. */
  openIfRunning(dir: string): Promise<ThroughService | null>;
  page(): Promise<void>;
}

export const serviceOf = (home: string, program: string): Service | undefined =>
  !hasService()
    ? undefined
    : {
        open: (dir) => throughService(dir, home, program),
        openIfRunning: async (dir) => ((await hello(placeIn(home, 'queen').socket)) === null ? null : throughService(dir, home, program)),
        page: () => queen(['page'], home, program),
      };

// ---- the service ---------------------------------------------------------------------------------

interface Settings {
  page?: string;
}

const inoOf = (path: string): number | null => {
  try {
    return statSync(path).ino;
  } catch {
    return null;
  }
};

/** The service itself, for as long as it is the one of `home`. */
async function run(home: string): Promise<void> {
  // Before anything else, so that it is of the code that was loaded.
  const print = codePrint();
  const place = placeIn(home, 'queen');
  const say = (line: string): void => void process.stderr.write(`${line}\n`);
  onCrash(() => undefined);
  ownFolder(place.dir);
  ownFolder(join(place.socket, '..'));
  const before = await hello(place.socket);
  if (before?.print === print) return say(`one runs already, process ${before.pid}`);
  if (before !== null) await retire(place.socket);

  const passing = join(place.dir, 'passing');
  // Of one that was killed. Another that is still finishing keeps its own.
  if (existsSync(passing)) for (const name of readdirSync(passing)) if (!alive(Number(name))) rmSync(join(passing, name), { recursive: true, force: true });

  const queens = new Queens({
    open: (dir, tell) => openBridge({ dir, worker: [] }, false, tell),
    stamp: (dir) => {
      takeUpQueen(dir);
      const { node } = readJson<{ node?: string }>(join(dir, CONFIG), {});
      const key = existsSync(join(dir, 'queen.key')) ? statSync(join(dir, 'queen.key')) : null;
      return JSON.stringify([node, key?.ino, key?.mtimeMs]);
    },
    dirs: readJson<{ dirs: string[] }>(queensOf(place), { dirs: [] }).dirs.filter((dir) => existsSync(join(dir, CONFIG))),
    remember: (dirs) => writeJson(queensOf(place), { dirs }),
    say,
  });
  const shared = sharedQueen(home);
  if (existsSync(join(shared, CONFIG))) {
    try {
      queens.at(shared);
    } catch (thrown) {
      say(String(thrown));
    }
  }

  const tickets = ticketsHere();
  const page = queenPage({
    queens: {
      all: () =>
        queens.all().map((one) => {
          if ('error' in one) return one;
          const { dir, queen } = one;
          const { node, bridge, queen: id } = queen.open;
          return { dir, id, node, bridge, takeIn: () => queen.takeIn(), lines: linesOf(dir, node, () => forOthers(home, node)) };
        }),
    },
    clock: systemClock,
    token: tokenIn(place.token),
    tickets,
    places: placesOf({ home, here: 'queen', nodes: () => queens.all().flatMap((one) => ('error' in one ? [] : [one.queen.open.node])) }),
  });
  let shown: Hello['page'] = { problem: 'its page is not up yet' };
  const show = async (): Promise<void> => {
    let settings: Settings;
    try {
      settings = readJson<Settings>(settingsOf(place), {});
    } catch {
      // Looked at again every little while: a file somebody is mending must not end the service.
      shown = { problem: `${settingsOf(place)} cannot be read as JSON: mend it, or remove it` };
      return;
    }
    shown = await showPage(page, { page: settings.page, where: settingsOf(place), keep: (at) => writeJson(settingsOf(place), { ...settings, page: at }) }, PAGE_PORT);
  };
  await show();

  let mine: number | null = null;
  let unwatch: () => void = () => undefined;
  let leaving = false;
  const letGo = async (): Promise<void> => {
    unwatch();
    await page.close();
    if (mine !== null && inoOf(place.socket) === mine) {
      rmSync(place.socket, { force: true });
      rmSync(place.running, { force: true });
    }
    void leave();
  };
  /** Ends the process once what it has going is answered. */
  const leave = async (): Promise<void> => {
    if (leaving) return;
    leaving = true;
    systemClock.after(DRAIN_MS, () => process.exit(0));
    await service.drained();
    process.exit(0);
  };
  const service = new QueenService({
    queens,
    print,
    pid: process.pid,
    passing: join(passing, String(process.pid)),
    clock: systemClock,
    random: systemRandom,
    page: () => shown,
    ticket: () => tickets.give(),
    leaving: letGo,
  });
  const making = `${place.socket}.${process.pid}`;
  rmSync(making, { force: true });
  await service.listen(making);
  chmodSync(making, 0o600);
  mine = inoOf(making);
  renameSync(making, place.socket);
  // After the socket is this one's: of two started at once, the one that stays is the one it names.
  writeJson(place.running, { pid: process.pid });
  say(`runs as process ${process.pid}; ${'url' in shown ? `page at ${shown.url}` : shown.problem}`);

  const watch = (): void => {
    unwatch = systemClock.after(WATCH_MS, () => {
      if (inoOf(place.socket) !== mine) {
        say('another one took its place, or its folder is gone');
        service.stop();
        void letGo();
        return;
      }
      if ('problem' in shown) void show().finally(watch);
      else watch();
    });
  };
  watch();
  onSignal(async () => {
    service.stop();
    unwatch();
    await page.close();
    // One that was replaced and still ends what it had going leaves alone what is now another's.
    if (inoOf(place.socket) !== mine) return;
    rmSync(place.socket, { force: true });
    rmSync(place.running, { force: true });
  });
}

// ---- nectary queen -------------------------------------------------------------------------------

/** `nectary queen [page|status|stop|run]`. */
export async function queen(words: string[], home: string, program: string): Promise<void> {
  const [word = 'page', ...more] = words;
  const json = more.includes('--json');
  if (!['page', 'status', 'stop', 'run'].includes(word) || more.some((one) => one !== '--json') || (json && word !== 'status')) {
    failUsage('  nectary queen           opens the page of the queen, this machine that sends work: her jobs\n  nectary queen status    whether its service runs, and where; --json for a program\n  nectary queen stop      ends it; the next command that needs it starts it again');
  }
  if (!hasService()) fail('there is no service here: on Windows, or with NECTARY_QUEEN=off, each command works by itself');
  if (word === 'run') return run(home);
  const place = placeIn(home, 'queen');
  if (word === 'stop') {
    const there = await hello(place.socket).catch(() => ({ pid: endStuck(place) }));
    if (there === null) return say('it did not run');
    await retire(place.socket);
    return say(done(`stopped, process ${there.pid}. The jobs it sent go on; the next command that needs it starts it again`));
  }
  if (word === 'status') {
    const there = await hello(place.socket);
    if (json) return say(JSON.stringify(there === null ? { runs: false } : { runs: true, ...there, log: place.log }, null, 2));
    if (there === null) return say('it does not run; the next command that needs it starts it');
    return say(
      [
        `runs for ${duration(Math.max(0, Math.round((systemClock.nowMs() - there.since_ms) / 1000)) * 1000)}, process ${there.pid}`,
        `  page     ${'url' in there.page ? there.page.url : there.page.problem}`,
        ...there.queens.map((one) => `  queen    ${one.dir}${one.error === undefined ? `, through ${new URL(one.node!).origin}` : `: ${one.error}`}`),
        `  log      ${place.log}`,
      ].join('\n'),
    );
  }
  const { ticket, page } = await ticketFor(await reach(home, program));
  if ('problem' in page) fail(page.problem);
  const address = `${page.url}/#${ticket}`;
  say(`${page.url} has the jobs this machine sends, for a browser of this machine. To let one in, good once and for two minutes:`, next(address));
  openBrowser(address);
}

/** Ends one that runs and answers nobody, once sure that the process noted is one. Its jobs are in their journals. */
function endStuck({ running }: Place): number {
  const { pid } = readJson<{ pid?: number }>(running, {});
  const command = pid === undefined ? '' : commandOf(pid);
  if (pid === undefined || !/ queen run\s*$/.test(command)) fail(`something answers nobody at its socket, and it is not known which process: ${running} does not say`);
  process.kill(pid, 'SIGKILL');
  return pid;
}
