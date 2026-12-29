// A worker on the virtual clock that is told what it holds, as its screen finds it: its real view and its real approvals,
// over a policy on disk.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Approvals, type Ask } from '../../../src/cli/approvals.ts';
import { bare } from '../../../src/cli/console/lines.ts';
import type { Key } from '../../../src/cli/console/screen.ts';
import { WorkerConsole } from '../../../src/cli/console/worker-console.ts';
import { WorkerReader, type Found, type WorkerSource } from '../../../src/cli/console/worker-state.ts';
import { WorkerPageView } from '../../../src/cli/worker-page.ts';
import type { NodeContact } from '../../../src/cli/worker-view.ts';
import type { Depth } from '../../../src/cli/look.ts';
import { EventLog } from '../../../src/cli/screen.ts';
import { modelsOf, parsePolicy, type WorkerSnapshot } from '../../../src/worker/index.ts';
import { fingerprint } from '../../../src/protocol/index.ts';
import { newKeyPair, SeededRandom, T0, VirtualClock } from '../../../src/testkit/index.ts';

const keys = new SeededRandom(9701);
export const worker = newKeyPair(keys);
export const laptop = newKeyPair(keys);
export const other = newKeyPair(keys);
export const JOBS = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(32)) as [string, string, string, string];

export const HOSTS: Ask = { job_id: JOBS[2], queen: laptop.id, hosts: ['repo.example', 'files.example'] };
export const SETUP: Ask = { job_id: JOBS[3], queen: other.id, hosts: [], image: `gcc@sha256:${'c'.repeat(64)}`, setup: 'apt-get update\n  apt-get install -y ninja\n# \u202eend\u001b[2K\rrm -rf /' };

const dirs: string[] = [];
export function cleanUp(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** It works for two queens, one of which the node gives no name, and has nothing in hand. */
export function workerWorld() {
  const clock = new VirtualClock(T0);
  const log = new EventLog(null);
  const written = {
    queens: { [laptop.id]: { kinds: ['command', 'agent'], sandboxes: ['docker', 'host'], egress: ['example.org'] }, [other.id]: { kinds: ['command'], sandboxes: ['docker'] } },
    adapters: ['claude', 'codex'],
    models: { claude: ['opus', 'sonnet'] },
    images: [`gcc@sha256:${'c'.repeat(64)}`],
    image_notes: 'gcc 12, make',
    resources: { cpu: 4, memory_mb: 8192 },
    egress: [],
    max_wall_s: 7200,
    max_out_bytes: 1_000_000,
    slots: 3,
    keep_idle_ms: 0,
  };
  const policy = parsePolicy(written);
  const dir = mkdtempSync(join(tmpdir(), 'nectary-worker-top-'));
  dirs.push(dir);
  const policyFile = join(dir, 'policy.json');
  writeFileSync(policyFile, JSON.stringify(written));
  const asks: Ask[] = [];
  let changes = 0;
  const approvals = new Approvals({ policyFile, asked: async () => structuredClone(asks), clock, onAsk: () => undefined, onChange: () => void (changes += 1) });
  const snapshot: WorkerSnapshot = { policy, free_slots: 3, paused: [], jobs: [] };
  const contact: NodeContact = { answers: true, since_ms: T0 };
  const view = new WorkerPageView({ machine: 'box', approvals, key: worker.id, node: 'https://node.example:7443/#pin', policyFile, clock, log, names: async () => [{ key: laptop.id, name: 'laptop' }] });
  const sent: Array<{ job_id: string; how: string }> = [];
  const source: WorkerSource & { stopped: boolean; down: Error | null; hello: Partial<Found['hello']>; hold: Promise<void> | null } = {
    stopped: false,
    down: null,
    hello: {},
    hold: null,
    look: async () => {
      if (source.hold !== null) await source.hold;
      if (source.down !== null) throw source.down;
      if (source.stopped) return null;
      return {
        hello: { pid: 4321, since_ms: T0, ready: view.ready, doing: view.doing, renewing: false, running: view.running, ...source.hello },
        state: structuredClone(view.state()),
        models: Object.fromEntries(policy.adapters.map((name) => [name, modelsOf(policy, name)])),
      };
    },
    allow: async (leave) => {
      sent.push({ job_id: leave.job_id, how: leave.how });
      approvals.allow(leave);
    },
  };
  return {
    clock,
    log,
    view,
    snapshot,
    contact,
    asks,
    approvals,
    source,
    sent,
    changes: () => changes,
    begin: () => view.begin({ snapshot: () => snapshot, contact: () => contact }),
    reader: () => new WorkerReader(source, clock),
    policy: () => JSON.parse(readFileSync(policyFile, 'utf8')) as { queens: Record<string, { egress?: string[]; setups?: string[]; images?: string }>; grants?: Record<string, { egress?: string[] }> },
  };
}

export type World = ReturnType<typeof workerWorld>;

/** Two jobs run, one of which prints what it must not get to do to a terminal, and two wait for a yes. */
export async function busy(): Promise<World> {
  const w = workerWorld();
  w.begin();
  const base = { kind: 'command' as const, phase: 'running' as const, since_ms: T0 };
  w.snapshot.jobs.push(
    { ...base, job_id: JOBS[0], queen: laptop.id, seq: 0, output_at_ms: T0 + 60_000, tail: 'compiling\n\x1b]0;mine now\x07\x1b[2J\x1b[31mtests\x1b[0m 10%\rtests \x9b5A20%\u202e\n' },
    { ...base, job_id: JOBS[1], queen: other.id, seq: 1, kind: 'agent', output_at_ms: null, tail: '' },
  );
  w.snapshot.free_slots = 1;
  w.snapshot.paused.push({ adapter: 'codex', why: 'rate_limited', until_ms: T0 + 365_000 });
  w.log.add(T0, 'connected to the node');
  w.log.add(T0, `job aaaaaaaa started, for queen ${fingerprint(laptop.id)}`);
  w.log.add(T0 + 5_000, `job bbbbbbbb (follow-up 1) started, for queen ${fingerprint(other.id)}`);
  w.asks.push(HOSTS, SETUP);
  await w.approvals.look();
  await w.clock.advanceAsync(65_000);
  return w;
}

/** The screen of `w` with somebody at it: what is on it is drawn after each key, as it is on a terminal. */
export async function sitting(w: World, size = { width: 120, height: 40 }, depth: Depth = 'none') {
  const screen = new WorkerConsole(w.reader(), { clock: w.clock, depth });
  const ended: unknown[][] = [];
  const draw = (): string[] => screen.lines(size).map(bare);
  screen.start({ changed: () => void draw(), end: (...fault) => void ended.push(fault) });
  const settle = (): Promise<void> => w.clock.advanceAsync(0);
  await settle();
  return {
    screen,
    ended,
    rows: draw,
    text: () => draw().join('\n'),
    foot: () => draw().at(-1)!,
    said: () => draw().at(-2)!,
    settle,
    press: async (...keys: Key[]) => {
      for (const key of keys) screen.key(key);
      await settle();
    },
  };
}
