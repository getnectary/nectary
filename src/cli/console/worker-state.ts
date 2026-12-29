// What the worker of this machine knows now, gathered from what its page shows and `nectary worker status` says: the node,
// what runs here, what is lent and to whom, and the jobs that wait for its owner's yes.
//
// What was known stays when it does not answer or has stopped, with of when it is. All that somebody else wrote is
// cleaned here, before anything is made of it.

import type { Clock } from '../../ports.ts';
import type { KeyId } from '../../protocol/index.ts';
import { letWords, wants, type Ask, type Leave } from '../approvals.ts';
import type { WorkerHello } from '../worker-desk.ts';
import type { WorkerState } from '../worker-page.ts';
import { clean, printed, why } from './text.ts';

/** A question that has had no answer for this long is said to have none yet. */
export const SLOW_MS = 5_000;

export interface AskRow {
  job_id: string;
  /** Of all that it asks: a yes names it, and so is for what was shown and nothing else. */
  mark: string;
  /** What the node calls the queen; her key when it gives no name. */
  of: string;
  /** What this machine knows her by, which no node can change. */
  key: string;
  hosts: string[];
  image?: string;
  /** Every line of it. */
  setup?: string[];
  asks_to: string;
  /** What every job of hers may do after a yes for always. */
  always: string;
}

export interface JobRow {
  job_id: string;
  of: string;
  kind: string;
  phase: WorkerState['jobs'][number]['phase'];
  /** Which follow-up; 0 is the job itself. */
  seq: number;
  since_ms: number;
  output_at_ms: number | null;
  /** What it printed last. */
  lines: string[];
  ended?: string;
  kept_until_ms?: number;
}

export interface QueenRow {
  key: string;
  name?: string;
  kinds: string[];
  sandboxes: string[];
  any_command: boolean;
  egress: 'any' | string[];
  any_image: boolean;
  setups: 'any' | number;
  docker: boolean;
}

export interface Lends {
  slots: number;
  /** Null when it is not known. */
  free: number | null;
  cpu: number;
  memory_mb: number;
  gpus: string[];
  agents: Array<{ name: string; models: string[] }>;
  egress: 'any' | string[];
  image: string | null;
  max_wall_s: number;
  paused: Array<{ what: string; until_ms: number | null }>;
}

export interface WorkerRow {
  pid: number;
  /** Since when it runs. */
  since_ms: number;
  machine: string;
  key: string;
  node: string;
  /** Null until it has said anything, or when it is not known. */
  node_answers: boolean | null;
  node_since_ms: number | null;
  /** It takes work; until then `doing` says what it is at, and after, what goes on behind. */
  ready: boolean;
  doing: string | null;
  /** It starts again by itself once what runs has ended. */
  renewing: boolean;
  /** Why what follows is not all there is to know. */
  partly?: string;
  running: number;
  lends: Lends | null;
  works_for: QueenRow[];
  asks: AskRow[];
  jobs: JobRow[];
  lately: Array<{ at_ms: number; text: string }>;
}

export interface WorkerNow {
  now_ms: number;
  /** Whether a worker of this machine runs. */
  runs: boolean;
  /** Why nothing new can be known. */
  problem?: string;
  /** Of when what is known is, once it cannot be known any more how it is now. */
  as_of_ms?: number;
  /** Null when nothing was ever known. */
  worker: WorkerRow | null;
}

/** What a look at it finds. */
export interface Found {
  hello: Pick<WorkerHello, 'pid' | 'since_ms' | 'ready' | 'doing' | 'renewing' | 'running'>;
  state: WorkerState;
  /** The models of each agent CLI, as the policy has them. */
  models: Record<string, string[]>;
  /** Why the jobs, the slots and what happened are not in `state`. */
  partly?: string;
}

export interface WorkerSource {
  /** Null when no worker of this machine runs. */
  look(): Promise<Found | null>;
  /** The yes of its owner. The same one again is one yes. */
  allow(leave: { job_id: string; mark: string; how: Leave }): Promise<void>;
}

export const STOPPED = 'the worker of this machine has stopped: nectary worker start starts it again';

const words = (list: string[]): string[] => list.map(clean);
const reach = (egress: 'any' | string[]): 'any' | string[] => (egress === 'any' ? 'any' : words(egress));

function askRow({ job_id, mark, of, key, hosts, image, setup }: WorkerState['asks'][number]): AskRow {
  // Whose it is plays no part in what it asks to do.
  const ask: Ask = { job_id, queen: key as KeyId, hosts, ...(image === undefined ? {} : { image }), ...(setup === undefined ? {} : { setup }) };
  return {
    job_id: clean(job_id),
    mark,
    of: clean(of),
    key: clean(key),
    hosts: words(hosts),
    ...(image === undefined ? {} : { image: clean(image) }),
    ...(setup === undefined ? {} : { setup: words(setup.split('\n')) }),
    asks_to: clean(wants(ask)),
    always: clean(letWords(ask, 'always', false)),
  };
}

function workerRow({ hello, state, models, partly }: Found): WorkerRow {
  const { contact, lends } = state;
  return {
    pid: hello.pid,
    since_ms: hello.since_ms,
    machine: clean(state.machine),
    key: clean(state.key),
    node: clean(state.node),
    node_answers: contact?.answers ?? null,
    node_since_ms: contact?.since_ms ?? null,
    ready: hello.ready,
    doing: hello.doing === null ? null : clean(hello.doing),
    renewing: hello.renewing,
    ...(partly === undefined ? {} : { partly: clean(partly) }),
    running: hello.running,
    lends:
      lends === null
        ? null
        : {
            slots: lends.slots,
            free: partly === undefined ? lends.free_slots : null,
            cpu: lends.cpu,
            memory_mb: lends.memory_mb,
            gpus: words(lends.gpus),
            agents: lends.agents.map((name) => ({ name: clean(name), models: words(models[name] ?? []) })),
            egress: reach(lends.egress),
            image: lends.image === null ? null : clean(lends.image),
            max_wall_s: lends.max_wall_s,
            paused: lends.paused.map(({ what, until_ms }) => ({ what: clean(what), until_ms })),
          },
    works_for: state.works_for.map(({ name, ...one }) => ({ ...one, key: clean(one.key), ...(name === undefined ? {} : { name: clean(name) }), kinds: words(one.kinds), sandboxes: words(one.sandboxes), egress: reach(one.egress) })),
    asks: state.asks.map(askRow),
    jobs: state.jobs.map(({ tail, of, kind, job_id, phase, seq, since_ms, output_at_ms, ended, kept_until_ms }) => ({
      job_id: clean(job_id),
      of: clean(of),
      kind: clean(kind),
      phase,
      seq,
      since_ms,
      output_at_ms,
      lines: printed(tail),
      ...(ended === undefined ? {} : { ended: clean(ended) }),
      ...(kept_until_ms === undefined ? {} : { kept_until_ms }),
    })),
    // The worker notes a queen that the node gives no name by her key, and calls her by the word it has in its files.
    lately: state.lately.map(({ at_ms, text }) => ({ at_ms, text: clean(text) })),
  };
}

export class WorkerReader {
  private readonly source: WorkerSource;
  private readonly clock: Clock;
  private worker: WorkerRow | null = null;
  private runs = false;
  private problem: string | undefined;
  private read_ms = 0;
  /** Since when a question has had no answer; null when there is none. */
  private asked_ms: number | null = null;
  private reading: Promise<void> | null = null;

  constructor(source: WorkerSource, clock: Clock) {
    this.source = source;
    this.clock = clock;
  }

  /** As far as it is known: asks nobody. */
  now(): WorkerNow {
    const now = this.clock.nowMs();
    const slow = this.asked_ms !== null && now - this.asked_ms >= SLOW_MS;
    const problem = this.problem ?? (slow ? 'the worker of this machine has not answered yet' : undefined);
    return { now_ms: now, runs: this.runs, ...(problem === undefined ? {} : { problem }), ...(problem === undefined || this.worker === null ? {} : { as_of_ms: this.read_ms }), worker: this.worker };
  }

  /** Whether the last look went wrong: that no worker runs is an answer. */
  get failed(): boolean {
    return this.problem !== undefined && this.problem !== STOPPED;
  }

  /** Looks again; one look at a time. */
  refresh(): Promise<void> {
    this.reading ??= this.look().finally(() => (this.reading = null));
    return this.reading;
  }

  /** Answers once what is known is of after it: until then the job would still be shown as one that waits. */
  async allow(ask: Pick<AskRow, 'job_id' | 'mark'>, how: Leave): Promise<void> {
    await this.source.allow({ job_id: ask.job_id, mark: ask.mark, how });
    await this.reading;
    await this.refresh();
  }

  private async look(): Promise<void> {
    this.asked_ms = this.clock.nowMs();
    try {
      const found = await this.source.look();
      this.runs = found !== null;
      this.problem = found === null ? STOPPED : undefined;
      if (found === null) return;
      this.worker = workerRow(found);
      this.read_ms = this.clock.nowMs();
    } catch (thrown) {
      this.problem = why(thrown);
    } finally {
      this.asked_ms = null;
    }
  }
}
