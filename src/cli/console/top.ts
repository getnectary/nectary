// `nectary top`: the queen of this machine in a terminal. Where nobody can sit at one, a pipe or --plain, it says the same
// things once and ends.

import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DirJournal, openJob, type BridgeCalls } from '../../bridge/index.ts';
import type { Clock } from '../../ports.ts';
import { NectaryError, type Job } from '../../protocol/index.ts';
import { hello, QueenClient } from '../../queen/index.ts';
import { systemClock, systemRandom } from '../../runtime/index.ts';
import { loadIdentity } from '../common.ts';
import { linesOf } from '../lend-line.ts';
import { depthOf } from '../look.ts';
import { CONFIG, DEFAULT_DIR, readConfig } from '../project-dir.ts';
import { openBridge } from '../project.ts';
import { hasService, reach } from '../queen.ts';
import { placeIn } from '../service.ts';
import { forOthers, projectDirFor } from '../setup.ts';
import { drawer, guard, wanted } from './open.ts';
import { QueenConsole } from './queen-console.ts';
import { installLine, joinLine, plainText } from './queen-screen.ts';
import { QueenReader, type Held, type QueenSource } from './queen-state.ts';

const toStderr = (line: string): void => void process.stderr.write(`${line}\n`);

/**
 * The jobs in the journal of the project in `dir`, the newest first. Read and not opened as a bridge does: that takes
 * the bytes of every input in too, and here nothing is sent.
 */
export function journalOf(dir: string): () => Job[] {
  const opened = new Map<string, Job | null>();
  let journal: DirJournal | null = null;
  return () => {
    const key = join(dir, 'project.key');
    if (!existsSync(join(dir, 'journal')) || !existsSync(key)) return [];
    journal ??= new DirJournal(join(dir, 'journal'));
    const saved = journal.read();
    if (saved === null) return [];
    const { secrets } = loadIdentity(key, systemRandom);
    const forgotten = new Set(saved.forgotten ?? []);
    const jobs = saved.jobs.flatMap(({ envelope, closed }) => {
      const name = String(envelope?.sig);
      if (!opened.has(name)) {
        try {
          opened.set(name, openJob(envelope, secrets).job);
        } catch {
          // The bridge leaves such an entry aside, and `nectary jobs aside` says why.
          opened.set(name, null);
        }
      }
      const job = opened.get(name)!;
      return job === null || closed === true || forgotten.has(job.job_id) ? [] : [job];
    });
    return jobs.sort((a, b) => b.created_at_ms - a.created_at_ms || (a.job_id < b.job_id ? -1 : 1));
  };
}

/** By the folder it is of; by the whole path when another one's is called the same. */
function namesOf(dirs: string[]): (dir: string) => string {
  const folderOf = (dir: string): string => (basename(dir) === DEFAULT_DIR ? basename(dirname(dir)) : 'this machine');
  return (dir) => (dirs.filter((one) => folderOf(one) === folderOf(dir)).length > 1 ? (basename(dir) === DEFAULT_DIR ? dirname(dir) : dir) : folderOf(dir));
}

export interface SourceOptions {
  home: string;
  program: string;
  cwd: string;
  say: (line: string) => void;
}

/** The projects of this machine, through its service; where there can be none, that of this folder and by itself. */
export async function queenSource({ home, program, cwd, say }: SourceOptions): Promise<QueenSource> {
  const own = projectDirFor(home, cwd);
  const hasOwn = existsSync(join(own, CONFIG));
  const held = new Map<string, Held>();
  const hold = (dir: string, name: string, node: string, calls: () => Held['calls']): Held => {
    const before = held.get(dir);
    if (before !== undefined && before.node === node && before.name === name) return before;
    const request = linesOf(dir, node, () => forOthers(home, node));
    const one: Held = { dir, name, node, calls: calls(), known: journalOf(dir), invite: (id) => request.invite(id, undefined) };
    held.set(dir, one);
    return one;
  };

  let served = hasService();
  if (served) {
    try {
      await reach(home, program);
    } catch (thrown) {
      served = false;
      say(`nectary works by itself this time, ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    }
  }
  if (!served) {
    return {
      projects: async () => {
        const config = hasOwn ? readConfig(own) : null;
        if (config === null) return [];
        // Nothing it says may go on the screen from behind it.
        return [hold(own, namesOf([own])(own), config.node, () => openBridge({ dir: own, donor: [] }, false, () => undefined).bridge)];
      },
    };
  }

  const { socket } = placeIn(home, 'queen');
  const through = (dir: string): Held['calls'] => {
    const client = (at: () => Promise<string>): BridgeCalls => new QueenClient({ project: dir, reach: at, random: systemRandom, say: () => undefined });
    // To look does not start a service that somebody stopped, nor put another in its place; to ask for something does.
    const looking = client(async () => socket);
    const asking = client(() => reach(home, program));
    return {
      open: (mark) => looking.open(mark),
      status: (id) => looking.status(id),
      logs: (id) => looking.logs(id),
      workers: () => looking.workers(),
      meet: () => looking.meet(),
      stop: (id, reason) => asking.stop(id, reason),
    };
  };
  // The service knows a project from the first command that names it, and this may be that one.
  if (hasOwn) await new QueenClient({ project: own, reach: () => reach(home, program), random: systemRandom, say }).project().catch(() => undefined);
  return {
    projects: async () => {
      const there = await hello(socket);
      if (there === null) throw new NectaryError('unavailable', 'the service of the queen has stopped; the next command that needs it starts it again');
      const name = namesOf(there.projects.map(({ dir }) => dir));
      return there.projects.map((one) => (one.node === undefined ? { dir: one.dir, name: name(one.dir), error: one.error ?? 'its service does not say why' } : hold(one.dir, name(one.dir), one.node, () => through(one.dir))));
    },
  };
}

/** All of it once, as it is now: words, or what the screen is made from. */
export async function once(source: QueenSource, clock: Clock, json: boolean): Promise<{ text: string; ok: boolean }> {
  const reader = new QueenReader(source, clock);
  await reader.refresh();
  const { read: _read, ...now } = reader.now();
  return { text: json ? `${JSON.stringify(now, null, 2)}\n` : plainText(reader.now()), ok: now.problem === undefined };
}

export async function top(args: string[], home: string, program: string): Promise<void> {
  const how = wanted(args);
  const { stdin, stdout } = process;
  const ink = await drawer(how, 'nectary queen');
  const source = await queenSource({ home, program, cwd: process.cwd(), say: toStderr });
  if (ink === null) {
    const { text, ok } = await once(source, systemClock, how.json);
    stdout.write(text, () => process.exit(ok ? 0 : 2));
    return;
  }
  const depth = depthOf(process.env);
  const screen = new QueenConsole(new QueenReader(source, systemClock), { clock: systemClock, random: systemRandom, depth });
  await ink.showScreen(screen, { clock: systemClock, depth, stdin, stdout, guard });
  const lines = screen.lent().flatMap((line) => [joinLine(line), ...(installLine(line) === null ? [] : [`or, where Nectary is not installed:\n${installLine(line)}`])]);
  stdout.write(lines.length === 0 ? '' : `${lines.join('\n')}\n`, () => process.exit(0));
}
