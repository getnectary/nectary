// The page of a machine that lends itself: whether the node answers, what is lent and to whom, what runs now with what it
// last printed, and the jobs that wait for its owner to say yes to more than that. Its owner is the only one who sees the
// work of others here, since it runs on what is theirs. It is on that machine alone, unless its owner had it open to
// others too, behind a password.
//
// It gives leave to a job that waits and does nothing else: what starts, stops or repeats work is whoever sent it.

import { z } from 'zod';
import { ANY_COMMAND, pausedName, type WorkerSnapshot } from '../worker/index.ts';
import { FrontPage, LocalPage, NAME, pageJson, parseWire, type Door, type PageAnswer, type Tickets } from '../node/index.ts';
import type { Clock } from '../ports.ts';
import { fingerprint, isKeyId, type KeyId } from '../protocol/index.ts';
import { markOf, readable, type Approvals } from './approvals.ts';
import type { NodeContact } from './worker-view.ts';
import { pageHtml } from './pages.ts';
import type { Places } from './places.ts';
import type { EventLog } from './screen.ts';

const LATELY = 20;
/** Names change seldom, and the page is drawn every few seconds. */
const NAMES_LAST_MS = 60_000;
const NAMES_AGAIN_MS = 5_000;
/** What waits is asked for this often while somebody looks. */
const ASKS_AGAIN_MS = 2_500;

const AllowSchema = z.object({ job_id: z.string().regex(/^[0-9a-f]{32}$/), mark: z.string().regex(/^[0-9a-f]{64}$/), how: z.enum(['once', 'always']) }).strict();

export interface WorkerState {
  now_ms: number;
  /** What the machine calls itself. */
  machine: string;
  /** Its key in short, as the machines that send work show it. */
  key: string;
  node: string;
  /** It takes work. Until then, `doing` says what it is at; after, what goes on behind. */
  ready: boolean;
  doing: string | null;
  contact: NodeContact | null;
  lends: {
    slots: number;
    free_slots: number;
    cpu: number;
    memory_mb: number;
    gpus: string[];
    agents: string[];
    egress: 'any' | string[];
    /** What the image carries that a job gets when it names none. */
    image: string | null;
    max_wall_s: number;
    paused: Array<{ what: string; until_ms: number | null }>;
  } | null;
  /** Jobs that wait for more than this machine gives. `mark`: of all that is shown of one, which a leave for it names. */
  asks: Array<{ job_id: string; mark: string; of: string; /** Of who asks, whatever the node calls it. */ key: string; hosts: string[]; image?: string; /** Whole. */ setup?: string }>;
  works_for: Array<{ key: string; name?: string; kinds: string[]; sandboxes: string[]; any_command: boolean; egress: 'any' | string[]; any_image: boolean; setups: 'any' | number; /** Her jobs may have a Docker daemon of their own. */ docker: boolean }>;
  jobs: Array<{ job_id: string; of: string; kind: string; phase: WorkerSnapshot['jobs'][number]['phase']; seq: number; since_ms: number; output_at_ms: number | null; tail: string; ended?: WorkerSnapshot['jobs'][number]['ended']; kept_until_ms?: number }>;
  lately: Array<{ at_ms: number; text: string }>;
  /** Where all of it is written, for its owner to change. */
  policy_file: string;
}

export interface WorkerPageViewOptions {
  machine: string;
  key: KeyId;
  node: string;
  policyFile: string;
  clock: Clock;
  log: EventLog;
  /** What the node calls those that send work: its word, shown beside the key that this machine knows them by. */
  names: () => Promise<unknown>;
  approvals: Approvals;
}

export class WorkerPageView {
  ready = false;
  doing: string | null = 'starting';
  private readonly options: WorkerPageViewOptions;
  private source: { snapshot: () => WorkerSnapshot; contact: () => NodeContact | null } | null = null;
  private names = new Map<KeyId, string>();
  private askAgainMs = 0;

  constructor(options: WorkerPageViewOptions) {
    this.options = options;
  }

  /** It takes work from now on. */
  begin(source: { snapshot: () => WorkerSnapshot; contact: () => NodeContact | null }): void {
    this.source = source;
    this.ready = true;
    this.doing = null;
    // So that the first look finds them.
    this.askNames();
  }

  get approvals(): Approvals {
    return this.options.approvals;
  }

  get running(): number {
    return this.source?.snapshot().jobs.filter(({ phase }) => phase === 'running').length ?? 0;
  }

  /** Jobs that wait for a leave of its owner, as of the last look. */
  get asking(): number {
    return this.ready ? this.options.approvals.current(Infinity).length : 0;
  }

  nameOf(queen: KeyId): string {
    return this.names.get(queen) ?? fingerprint(queen);
  }

  state(): WorkerState {
    const { machine, key, node, policyFile, clock, log, approvals } = this.options;
    this.askNames();
    const snapshot = this.source?.snapshot() ?? null;
    const policy = snapshot?.policy;
    const contact = this.source?.contact() ?? null;
    return {
      now_ms: clock.nowMs(),
      machine,
      key: fingerprint(key),
      node: new URL(node).origin,
      ready: this.ready,
      doing: this.doing,
      contact: contact === null ? null : { ...contact },
      lends:
        snapshot === null || policy === undefined
          ? null
          : {
              slots: policy.slots,
              free_slots: snapshot.free_slots,
              cpu: policy.resources.cpu,
              memory_mb: policy.resources.memory_mb,
              gpus: (policy.resources.gpus ?? []).map(({ model }) => model),
              agents: policy.adapters,
              egress: policy.egress,
              image: policy.images.length === 0 ? null : (policy.image_notes ?? policy.images[0]!),
              max_wall_s: policy.max_wall_s,
              paused: snapshot.paused.map((pause) => ({ what: pausedName(pause), until_ms: pause.until_ms })),
            },
      asks: (this.ready ? approvals.current(ASKS_AGAIN_MS) : []).map((ask) => ({
        job_id: ask.job_id,
        mark: markOf(ask),
        of: this.nameOf(ask.queen),
        key: fingerprint(ask.queen),
        hosts: ask.hosts,
        ...(ask.image === undefined ? {} : { image: ask.image }),
        ...(ask.setup === undefined ? {} : { setup: readable(ask.setup).join('\n') }),
      })),
      works_for: Object.entries(policy?.queens ?? {}).map(([id, lent]) => {
        const name = this.names.get(id as KeyId);
        return {
          key: fingerprint(id),
          ...(name === undefined ? {} : { name }),
          kinds: lent.kinds,
          sandboxes: lent.sandboxes,
          any_command: lent.agent_tools?.includes(ANY_COMMAND) === true,
          egress: lent.egress ?? [],
          any_image: lent.images === 'any',
          setups: lent.setups === 'any' ? 'any' : (lent.setups?.length ?? 0),
          docker: lent.docker === true && lent.sandboxes.includes('docker'),
        };
      }),
      jobs: (snapshot?.jobs ?? []).map(({ queen, ...job }) => ({ ...job, of: this.nameOf(queen) })),
      lately: log.last(LATELY).map(({ at_ms, text }) => ({ at_ms, text: this.withNames(text) })),
      policy_file: policyFile,
    };
  }

  /** What happened is noted by keys, which are what this machine knows; who reads it knows names. */
  private withNames(text: string): string {
    let named = text;
    for (const [key, name] of this.names) named = named.replaceAll(`queen ${fingerprint(key)}`, name);
    return named;
  }

  /** Behind the page, which goes on with those it has: a node that does not answer takes nothing from what is shown. */
  private askNames(): void {
    const now = this.options.clock.nowMs();
    if (now < this.askAgainMs) return;
    this.askAgainMs = now + NAMES_AGAIN_MS;
    this.options.names().then(
      (told) => {
        if (!Array.isArray(told)) return;
        this.names = new Map(told.flatMap((one: { key?: unknown; name?: unknown } | null) => (isKeyId(one?.key) && typeof one.name === 'string' && NAME.test(one.name) ? [[one.key, one.name] as const] : [])));
        this.askAgainMs = now + NAMES_LAST_MS;
      },
      () => undefined,
    );
  }
}

/** What is asked of it, whichever way whoever asks came in. */
async function answerWorkerCall(view: WorkerPageView, call: string, body: () => Promise<unknown>): Promise<PageAnswer | undefined> {
  if (call === 'GET /state') return pageJson(view.state());
  if (call === 'POST /allow') {
    view.approvals.allow(parseWire(AllowSchema, 'leave', await body()));
    return pageJson({ allowed: true });
  }
  return undefined;
}

export interface WorkerPageOptions {
  view: WorkerPageView;
  token: string;
  tickets: Tickets;
  places?: Places;
}

const HTML = (): string => pageHtml('worker-page.html');

export function workerPage({ view, token, tickets, places }: WorkerPageOptions): LocalPage {
  return new LocalPage({
    html: HTML(),
    token,
    tickets,
    lost: 'nectary worker page, on this machine, opens it',
    open: (call) => (call === 'GET /door' ? pageJson({ door: 'token' }) : undefined),
    call: async (call, ask) => (await places?.(call, ask)) ?? answerWorkerCall(view, call, ask.body),
  });
}

/** The same page for other machines, behind a password. */
export const workerFront = (view: WorkerPageView, door: Door, name: string): FrontPage => new FrontPage({ call: (call, body) => answerWorkerCall(view, call, body), html: HTML(), door, name });
