// A queen on the virtual clock, with a node and workers that follow a script, as `nectary top` finds her.

import type { LendLine } from '../../../src/cli/lend-line.ts';
import { QueenConsole } from '../../../src/cli/console/queen-console.ts';
import { bare } from '../../../src/cli/console/lines.ts';
import { QueenReader, type Held, type QueenSource } from '../../../src/cli/console/queen-state.ts';
import type { Key } from '../../../src/cli/console/screen.ts';
import type { Depth } from '../../../src/cli/look.ts';
import type { FakeScript } from '../../../src/testkit/index.ts';
import { SeededRandom, T0 } from '../../../src/testkit/index.ts';
import { workerA, workerB, SUMMARISE, world } from '../../bridge/world.ts';

/** Prints what a job must not get to do to a terminal, between two lines it may. */
export const WILD: FakeScript = {
  output: [
    { at_ms: 1_000, chunk: 'compiling\n' },
    { at_ms: 2_000, chunk: '\x1b]0;mine now\x07\x1b[2J\x1b[31mtests\x1b[0m 10%\rtests \x9b5A20%\u202e\n' },
  ],
  end: { kind: 'finish', at_ms: 600_000, message: 'Done.' },
};

export const lineFor = (request: string, overrides: Partial<LendLine> = {}): LendLine => ({
  id: 'ab'.repeat(32),
  code: `nectary2.${request.replace(/\W/g, '').repeat(6)}`,
  install: null,
  until_ms: T0 + 3_600_000,
  alone: false,
  ...overrides,
});

export function queenWorld(options: Parameters<typeof world>[0] = { script: WILD }) {
  const w = world(options);
  const asked = { stop: 0, invite: [] as string[] };
  let news: string[] = [];
  const held: Held = {
    dir: '/work/shop/.nectary',
    name: 'shop',
    node: 'https://node.example:7443',
    calls: {
      open: (mark) => w.bridge.open(mark),
      status: (id) => w.bridge.status(id),
      logs: (id) => w.bridge.logs(id),
      workers: () => w.bridge.workers(),
      meet: async () => news.splice(0),
      stop: (id, reason) => {
        asked.stop += 1;
        return w.bridge.stop(id, reason);
      },
    },
    known: () => w.bridge.known(),
    invite: async (request) => {
      asked.invite.push(request);
      return lineFor(request);
    },
  };
  const source: QueenSource & { list: Awaited<ReturnType<QueenSource['queens']>>; down: Error | null } = {
    list: [held],
    down: null,
    queens: async () => {
      if (source.down !== null) throw source.down;
      return source.list;
    },
  };
  const reader = new QueenReader(source, w.clock);
  return { ...w, held, source, reader, asked, joins: (words: string) => void (news = [words]) };
}

/** Two workers and three jobs: two run, and the third waits for a slot. */
export async function busy() {
  const q = queenWorld();
  q.worker(workerA);
  q.worker(workerB);
  const ids: string[] = [];
  const send = async (run: Parameters<typeof q.bridge.start>[0]['run']): Promise<void> => void ids.push((await q.during(q.bridge.start({ run }), 16_000)).job_id);
  await send(SUMMARISE);
  await send({ kind: 'agent', instructions: '\n  Mend the parser\nand its tests', adapters: ['fake'] });
  await send({ kind: 'agent', instructions: 'Write the docs', adapters: ['fake'] });
  return { ...q, ids: ids as [string, string, string] };
}

/** The screen of `q` with somebody at it. */
export function sitting(q: Awaited<ReturnType<typeof busy>> | ReturnType<typeof queenWorld>, size = { width: 120, height: 36 }, depth: Depth = 'none') {
  const screen = new QueenConsole(q.reader, { clock: q.clock, random: new SeededRandom(3), depth });
  const ended: unknown[][] = [];
  screen.start({ changed: () => undefined, end: (...fault) => void ended.push(fault) });
  const rows = (): string[] => screen.lines(size).map(bare);
  return {
    screen,
    ended,
    rows,
    text: () => rows().join('\n'),
    foot: () => rows().at(-1)!,
    said: () => rows().at(-2)!,
    /** Lets what was asked be answered; no time goes by. */
    settle: () => q.clock.advanceAsync(0),
    press: async (...keys: Key[]) => {
      for (const key of keys) screen.key(key);
      await q.clock.advanceAsync(0);
    },
  };
}
