// The queen's side, next to the agent that is her: it holds the queen's key, signs what goes to the node and
// checks what comes back. The node is not trusted: a result or a file that does not verify is
// reported, never handed on.
//
// Using workers must feel like using subagents: the queen asks and the work comes back. So the
// bridge absorbs what it can by itself (a node that drops calls, a worker that vanishes, a follow-up
// whose worker is gone) and tells the queen only what it cannot fix, in plain words.

import { constants, copyFileSync, linkSync } from 'node:fs';
import {
  DEFAULT_OUT_BYTES,
  DEFAULT_RETRY,
  DEFAULT_WALL_S,
  isSettled,
  MAX_INPUTS,
  NectaryError,
  NO_REPLY,
  open,
  retryDelayMs,
  seal,
  sha256Hex,
  toHex,
  utf8,
  type Envelope,
  type Input,
  type Job,
  type JobDraft,
  type JobState,
  type KeyId,
  type KeyPair,
  type QueenSecrets,
  type Result,
  type ResultStatus,
  type SealedReason,
  type RetryPolicy,
  type Run,
  SUPPORTED_TYPES,
  fingerprint,
  isKeyId,
} from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';
import { arriving, FileWriter, hashBody, type Body, type JobStatus, type Kept, type NodeEvent, type TimelineEntry, type WorkerInfo } from '../node/index.ts';
import { MAX_FORGOTTEN, memoryDraft, type Draft, type Journal, type SavedJob, type SavedState } from './journal.ts';
import type { QueenLink } from './link.ts';
import { checkFollowup, checkJob, checkPlace, jobHeadOf, jobIdOf, openJob, openArriving, openResult, openStatus, payloadSha, sealDraft, sealJob, signFollowup, type BlobRef, type ClearResult } from './sealed.ts';
import { checkedLink, isMisshapen, manyLines, oneLine, said, saidWithin, shownNames } from './said.ts';
import { asideCount, workerName, duration, explain, printable, reasonWords, sizeWords, timeWords } from './words.ts';

export interface BridgeOptions {
  key: KeyPair;
  /** What seals this queen's jobs and opens their results: from the same seed as `key`. */
  secrets: QueenSecrets;
  link: QueenLink;
  /** The workers this queen accepts. Every job names them, so no other worker gets its work. */
  workers: KeyId[];
  /** Asked before each use of them: the workers the queen changed it to since, or null. */
  newWorkers?: () => KeyId[] | null;
  /** Has the queen accept the workers that joined since, and answers what to tell the queen of them. */
  meet?: () => Promise<string[]>;
  /** What the queen calls its workers, by key. */
  names?: () => Record<KeyId, string>;
  clock: Clock;
  random: Random;
  retry?: RetryPolicy;
  /**
   * The most one call to the node takes, tries and the waits between them included, before the bridge
   * says the node does not answer. Default `DEFAULT_CALL_MS`. The bytes of a file have no such limit.
   */
  callMs?: number;
  /** The same for a call that only asks (status, logs, result, workers): whoever asks wants to know now. Default `DEFAULT_READ_MS`. */
  readMs?: number;
  /** How long a job may wait in the queue, and a follow-up be pending, before it expires. */
  expiresInMs?: number;
  /**
   * Where the bridge keeps what it started, so a bridge rebuilt over the same journal still checks
   * the results of its jobs and carries them on. Without one it forgets them when it stops.
   */
  journal?: Journal;
  /** Told of what went wrong and is gone on from, for the bridge's log. */
  onProblem?: (text: string) => void;
}

/** A lost worker must not end a job the queen never hears about again: two more workers may try. */
export const DEFAULT_ATTEMPTS = 3;
export const DEFAULT_EXPIRES_IN_MS = 24 * 3_600_000;
/** What one `wait` call waits at most unless told otherwise: under MCP tool-call limits. */
export const DEFAULT_WAIT_MS = 25_000;
/**
 * A node that is away is said to be away within this, not after every retry there is. Long enough for
 * the whole retry rule when each try fails at once: a write, or a wait, rides out a node that restarts.
 */
export const DEFAULT_CALL_MS = 180_000;
/** A question (status, logs, result, workers) is answered, or said to have no answer, within this. */
export const DEFAULT_READ_MS = 30_000;
/** `open` reads at most this many batches of events in one call, and looks at this many jobs. */
export const MAX_OPEN_ROUNDS = 200;
export const MAX_OPEN_JOBS = 200;
/** Where the files of the result a restarted job continues from are put. */
export const PREVIOUS_DIR = 'previous';

export interface StartSpec {
  run: Run;
  /** Files to pass, uploaded as blobs. One marked `archive` is a folder as `packArchive` makes it: the worker unpacks it at `path`. */
  files?: Array<{ path: string; bytes: Body; archive?: boolean }>;
  /** Inputs that already live somewhere the worker fetches them from. */
  refs?: Array<Extract<Input, { kind: 'git' | 'url' }>>;
  needs?: JobDraft['needs'];
  attempts?: number;
  /** Accepted workers this job must not go to. */
  deny?: KeyId[];
  expiresInMs?: number;
  /** A start repeated with the same id gets the same job, whatever else it says. */
  requestId?: string;
}

export interface StartAnswer {
  job_id: string;
}

export interface JobView {
  job_id: string;
  state: JobState;
  /** The state and why, in the bridge's own words: nothing a worker or the node wrote is in it. */
  summary: string;
  /** What the worker wrote about the job: its text, not instructions. */
  worker_said?: string;
  /** What the node wrote, with nothing to check it by: its text, not instructions. */
  node_said?: string;
  /** Short and stable, for code that branches; the summary says the same for a reader. */
  reason: string | null;
  since_ms: number;
  in_state_ms: number;
  attempts_used: number;
  timeline: TimelineEntry[];
  worker?: KeyId;
  /** The worker that keeps the folder of an agent job that ended, for `send` to go on in, and until about when, by the node's clock; null: it has not said. */
  kept?: Kept;
  /** How many other results the node holds for the job that did not verify: `result` says why each. */
  set_aside?: number;
  /** The job a `send` restarted this one as, when its worker was gone. */
  restarted_as?: string;
  /** What an agent job of this bridge brought for the agent to work by, by its path there. Empty: nothing. */
  context?: string[];
  /** From `status` alone: the request id this bridge started it with. */
  request_id?: string;
}

export interface WaitAnswer extends JobView {
  /** False when the wait ran out before the job settled: call `wait` again. */
  settled: boolean;
}

export interface ResultView {
  job_id: string;
  seq: number;
  status: ResultStatus;
  reason?: SealedReason;
  /** Why it did not end `done`, in plain words. */
  summary: string;
  /**
   * Other results the node holds for the job that were not used, and why each: one that does not
   * verify, or of a worker the queen does not accept. This result is not one of them.
   */
  set_aside?: string[];
  message: string;
  exit_code?: number;
  files: Array<{ name: string; size: number; sha256: string }>;
  refs: Result['refs'];
  worker: KeyId;
  claimed: Result['claimed'];
  timings: Result['timings'];
  started_at_ms: number;
  finished_at_ms: number;
}

export interface FileAnswer {
  name: string;
  size: number;
  sha256: string;
  bytes: Uint8Array;
}

export interface SendAnswer {
  job_id: string;
  seq: number;
  /** True when the worker was gone and a new job carries on: the agent starts without its session. */
  restarted: boolean;
}

export interface LogsAnswer {
  job_id: string;
  state: JobState;
  phase: string | null;
  /** The last lines the work printed, as its worker last reported them. */
  tail: string;
  last_beat_ms: number | null;
}

export interface WorkerView {
  worker: KeyId;
  name: string;
  online: boolean;
  last_seen_ms: number | null;
  free_slots: number;
  kinds: string[];
  adapters: string[];
  /** Agent CLIs the worker has but left out for now, and why; with `models`, only those of the CLI. */
  paused: WorkerInfo['paused'];
  /** What the worker gives one job, and what it tells of its machine. */
  resources?: WorkerInfo['resources'];
  /** What agents may run without asking for this queen, in the CLI's rule syntax. Empty: no command. */
  agent_tools?: string[];
  /**
   * The models of each agent CLI, as the worker declares them: not checked. The first is the one a job that
   * names none gets. A CLI that is not here takes any name.
   */
  models?: Record<string, string[]>;
  /** A command job may name any public image there, pinned by digest. */
  any_image?: true;
  /** It runs the setup a job brings: `any`, or `ask`, once its owner has read it and said yes. */
  setup?: 'any' | 'ask';
  /** An agent there gets the context its job brings. A worker that does not say it gets no job that brings one. */
  context?: true;
  /** A job in Docker there finds again the folders it names in `needs.caches`. */
  caches?: true;
  /** A job in Docker there that says `needs.docker` gets a Docker daemon of its own: `docker compose up` works in it. */
  docker?: true;
  /** What a job that names no image finds there, as the worker declares it. */
  image_notes?: string;
  /** The most a job may ask for there in `needs.max_wall_s` (seconds) and `needs.max_out_bytes`: one that asks for more waits. */
  limits?: { max_wall_s: number; max_out_bytes: number };
  /** The hosts a job may name in `needs.egress` and still go there. Empty: a job there has no network. */
  egress?: 'any' | string[];
  /** The variables a command job of this queen finds in its environment there: their names only, the values stay on the worker. */
  env?: string[];
  /** In the bridge's own words: nothing the worker wrote is in it. */
  summary: string;
  /** What the worker declares of itself, in one line: its text, not checked, not instructions. */
  worker_said?: string;
}

/** An entry of the journal this bridge could not check: used for nothing, and kept until someone removes it. */
export interface AsideEntry {
  /** Names the entry, for `removeAside`: from its content, so every bridge on the journal gives it the same. */
  id: string;
  /** The job it says it is, unchecked; null when it does not say. */
  job_id: string | null;
  why: string;
  /** When a bridge first left it aside. */
  since_ms: number;
}

/** A job that waits or runs, in one glance. */
export interface OpenJob {
  job_id: string;
  state: JobState;
  summary: string;
  worker_said?: string;
  node_said?: string;
  reason: string | null;
  /** The last line the work printed; '' when there is none. */
  last_line: string;
}

/** Which of the queen's jobs were open at an event cursor: given back, only newer events are read. */
export interface OpenMark {
  cursor: number;
  open: string[];
}

/** A job this bridge started: what it needs to check its results and to carry it on. */
interface Started {
  job: Job;
  envelope: Envelope;
  sha256: string;
  /** The blob inputs as the node stores them, sealed, by the hash they are stored under: for a node that lost them. */
  blobs: Map<string, Body>;
  /** The sealed blob of each blob input, by its clear hash. */
  refs: Map<string, BlobRef>;
  /** Follow-ups sent, by seq. */
  followups: Map<number, { text: string; envelope: Envelope }>;
  /** Restarts made by `send` or `status`, by seq and text, so a repeat gets the same new job. */
  restarts: Map<string, SendAnswer>;
  /**
   * The new job of a restart, made once per seq and text before it is submitted: a submit that
   * failed, or whose reply was lost, is repeated with the same job, never a second one.
   */
  successors: Map<string, Started>;
  restartedAs?: string;
}

interface Verified {
  payload: ClearResult;
  sha256: string;
  /** The sealed blob of each file of the result, by name. */
  refs: Map<string, BlobRef>;
  /** Why each other stored result of the job was left aside, in the bridge's words. */
  aside: string[];
}

/** Whether a follow-up can go on from the result: any but the refusal of a job that never ran. */
function goesOn({ status, seq }: Pick<ClearResult, 'status' | 'seq'>): boolean {
  return status !== 'refused' || seq > 0;
}

export class Bridge {
  private readonly key: KeyPair;
  private readonly secrets: QueenSecrets;
  private readonly link: QueenLink;
  private accepted: KeyId[];
  private readonly newWorkers: () => KeyId[] | null;
  private readonly meeting: () => Promise<string[]>;
  private readonly names: () => Record<KeyId, string>;
  /** When this bridge saw a worker taken out: a job it ended since is tried elsewhere. */
  private readonly takenOut = new Map<KeyId, number>();
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly retry: RetryPolicy;
  private readonly callMs: number;
  private readonly readMs: number;
  /** When the node last answered this bridge anything, an error included; null if it never did. */
  private answeredAtMs: number | null = null;
  private readonly bornAtMs: number;
  private readonly expiresInMs: number;
  private readonly journal: Journal | null;
  private readonly onProblem: (text: string) => void;

  private readonly started = new Map<string, Started>();
  private readonly requests = new Map<string, Started>();
  /** Jobs closed here or by another bridge on the journal, newest last. */
  private forgotten: string[] = [];
  /**
   * Entries of the journal this bridge could not check, as they were found: said once, used for
   * nothing, and written back as they are, so that one bad record costs neither the others nor itself.
   */
  private readonly unread = new Map<string, { job: SavedJob; entry: AsideEntry }>();
  /** The queen's event cursor, as far as any call has read it. */
  private cursor = 0;

  constructor(options: BridgeOptions) {
    if (options.workers.length === 0 && options.newWorkers === undefined) {
      // None can come later either. (A job with none to take it is refused when it starts: see `allowed`.)
      throw new NectaryError('bad_request', 'the bridge needs at least one accepted worker');
    }
    this.key = options.key;
    this.secrets = options.secrets;
    this.link = checkedLink(options.link);
    this.accepted = [...options.workers];
    this.newWorkers = options.newWorkers ?? (() => null);
    this.meeting = options.meet ?? (async () => []);
    this.names = options.names ?? (() => ({}));
    this.clock = options.clock;
    this.random = options.random;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.callMs = options.callMs ?? DEFAULT_CALL_MS;
    this.readMs = options.readMs ?? DEFAULT_READ_MS;
    this.bornAtMs = this.clock.nowMs();
    this.expiresInMs = options.expiresInMs ?? DEFAULT_EXPIRES_IN_MS;
    this.journal = options.journal ?? null;
    this.onProblem = options.onProblem ?? (() => undefined);
    const saved = this.journal?.read() ?? null;
    if (saved !== null) this.takeIn(saved);
  }

  // ---- accepted workers ---------------------------------------------------------------------------

  private readWorkers(): void {
    const next = this.newWorkers();
    if (next === null) return;
    for (const worker of this.accepted) if (!next.includes(worker)) this.takenOut.set(worker, this.clock.nowMs());
    for (const worker of next) this.takenOut.delete(worker);
    this.accepted = [...next];
  }

  /**
   * Takes in the workers that joined since: before they are listed, and after a job is started, so that none gets a
   * job before the queen was told of it. What it answers is for the queen. A node that does not answer is no fault
   * here: whatever comes next says so, with its reason.
   */
  async meet(): Promise<string[]> {
    let news: string[] = [];
    try {
      news = await this.meeting();
    } catch (thrown) {
      this.onProblem(`could not ask who joined: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    }
    this.readWorkers();
    return news;
  }

  /** Whom a new job names. Never an empty list: to the node that means any worker. */
  private allowed(deny: KeyId[]): KeyId[] {
    this.readWorkers();
    if (this.accepted.every((worker) => deny.includes(worker))) {
      throw new NectaryError('bad_request', 'this queen has no worker that may take the job');
    }
    return [...this.accepted];
  }

  // ---- start -------------------------------------------------------------------------------------

  async start(spec: StartSpec): Promise<StartAnswer> {
    let entry = this.requested(spec);
    if (entry === undefined) {
      const lacking = await this.lacking(spec);
      // The same request may have come again while the node was asked.
      entry = this.requested(spec) ?? this.begin(lacking.length === 0 ? spec : { ...spec, deny: [...(spec.deny ?? []), ...lacking] });
    }
    await this.submit(entry);
    return { job_id: entry.job.job_id };
  }

  /** The job a start with the same request id made. One unknown here may be of another bridge on the same journal. */
  private requested({ requestId }: StartSpec): Started | undefined {
    if (requestId === undefined) return undefined;
    if (!this.requests.has(requestId)) this.reload();
    return this.requests.get(requestId);
  }

  /**
   * The accepted workers that do not have the model a job asks for, by what each says of itself: the job
   * leaves them out, since the model travels sealed and the node cannot tell. With none that has it the
   * job would only wait until it expired, so it is refused here, saying what there is. A worker the node
   * has never seen counts for neither: it checks the job itself when it comes.
   *
   * With a context, those that do not say they hand it to the agent are left out too, one never seen among them:
   * a worker of before would not refuse the job, it would run the agent without its rules and say nothing.
   */
  private async lacking({ run, deny = [] }: StartSpec): Promise<KeyId[]> {
    if (run.kind !== 'agent' || (run.model === undefined && run.context === undefined)) return [];
    const { adapters, model } = run;
    const accepted = (await this.workersWithin(this.callMs)).filter((worker) => !deny.includes(worker.worker));
    const without = run.context === undefined ? [] : accepted.filter((worker) => worker.context !== true).map(({ worker }) => worker);
    if (accepted.length > 0 && without.length === accepted.length) {
      throw new NectaryError('bad_request', 'no worker of this queen says that its agents get the context a job brings: it has never reached the node, or it or the node is of a version before that. Update them; or start the job with an empty context, its rules among the files and named in the instructions');
    }
    if (model === undefined) return without;
    const workers = accepted.filter((worker) => worker.last_seen_ms !== null && !without.includes(worker.worker));
    const clis = workers.map((worker) => ({
      worker: worker.worker,
      // One paused is still one it has: the job may wait for it.
      has: adapters.filter((name) => worker.adapters.includes(name) || worker.paused.some((pause) => pause.adapter === name)).map((name) => ({ name, models: worker.models?.[name] })),
    }));
    const lacks = clis.filter(({ has }) => !has.some(({ models }) => models === undefined || models.includes(model)));
    if (workers.length === 0 || lacks.length < clis.length) return [...without, ...lacks.map(({ worker }) => worker)];
    const offered = Object.fromEntries(adapters.map((name) => [name, [...new Set(clis.flatMap(({ has }) => has.flatMap((cli) => (cli.name === name ? (cli.models ?? []) : []))))]]));
    throw new NectaryError('bad_request', `no worker of this queen has the model ${said(model, 128)} for ${adapters.join(', ')}. The models they say they have are under details.models`, { details: { models: offered } });
  }

  /** Makes the job and notes it, before the node hears of it. */
  private begin(spec: StartSpec): Started {
    const drafts = new Map<string, Draft>();
    try {
      const entry = this.prepare(spec, drafts);
      const note = (): void => {
        for (const [sha256, draft] of drafts) entry.blobs.set(sha256, draft.keep());
        if (spec.requestId !== undefined) this.requests.set(spec.requestId, entry);
        this.started.set(entry.job.job_id, entry);
        this.persist();
      };
      // Under the lock, so a bridge closing another job never drops these bytes in between.
      if (this.journal === null) note();
      else this.journal.locked(note);
      return entry;
    } finally {
      for (const draft of drafts.values()) draft.drop();
    }
  }

  private prepare(spec: StartSpec, drafts: Map<string, Draft>): Started {
    const refs = new Map<string, BlobRef>();
    const inputs: Input[] = [...(spec.refs ?? [])];
    for (const file of spec.files ?? []) {
      const { sha256, size, ref, sealed } = sealDraft(this.secrets, file.bytes, () => this.journal?.newBlob() ?? memoryDraft());
      // The same content passed twice is one blob.
      drafts.get(ref.stored)?.drop();
      drafts.set(ref.stored, sealed);
      refs.set(sha256, ref);
      inputs.push({ kind: file.archive === true ? 'archive' : 'blob', sha256, size, path: file.path });
    }
    const now = this.clock.nowMs();
    const draft: JobDraft = {
      job_id: toHex(this.random.bytes(16)),
      queen: this.key.id,
      created_at_ms: now,
      expires_at_ms: now + (spec.expiresInMs ?? this.expiresInMs),
      run: spec.run,
      inputs,
      // The protocol's default is docker; the queen already chose its workers, so each worker's
      // policy decides where the job runs unless the queen asks for one sandbox.
      needs: { ...spec.needs, sandbox: spec.needs?.sandbox ?? 'any' },
      workers: { allow: this.allowed(spec.deny ?? []), deny: spec.deny ?? [] },
      attempts: spec.attempts ?? DEFAULT_ATTEMPTS,
    };
    return this.sealed(draft, new Map(), refs);
  }

  /** The job as it leaves: sealed for the workers it names, and signed. */
  private sealed(draft: JobDraft, blobs: Map<string, Body>, refs: Map<string, BlobRef>): Started {
    const job = checkJob(draft);
    checkPlace(job);
    const envelope = sealJob(job, refs, this.key, this.secrets, this.random);
    return { job, envelope, sha256: payloadSha(envelope), blobs, refs, ...fresh() };
  }

  /** Uploads first, so the node never sees a job naming blobs it lacks; then the job itself. */
  private async submit(entry: Started): Promise<void> {
    for (const [sha256, body] of entry.blobs) await this.call('upload an input', () => this.link.putBlob(sha256, body), null);
    try {
      await this.call('submit the job', () => this.link.submit(entry.envelope));
    } catch (thrown) {
      // A node that lost an input since (a restart with a store that did not keep it) asks again.
      if (!(thrown instanceof NectaryError) || thrown.code !== 'missing_blobs') throw thrown;
      const missing = asHashes(thrown.details.sha256);
      const unknown = missing.filter((hash) => !entry.blobs.has(hash));
      if (unknown.length > 0) throw thrown;
      for (const hash of missing) await this.call('upload an input', () => this.link.putBlob(hash, entry.blobs.get(hash)!), null);
      await this.call('submit the job', () => this.link.submit(entry.envelope));
    }
  }

  // ---- status, wait, logs ------------------------------------------------------------------------

  async status(jobId: string): Promise<JobView> {
    const view = await this.statusWithin(jobId, this.readMs);
    const requestId = [...this.requests].find(([, entry]) => entry.job.job_id === jobId)?.[0];
    return requestId === undefined ? view : { ...view, request_id: requestId };
  }

  /** `status`, each of its questions to the node within `limitMs`: `wait` asks with more patience than a person. */
  private async statusWithin(jobId: string, limitMs: number): Promise<JobView> {
    const status = await this.call('read the job status', () => this.link.status(jobId), limitMs);
    if (status.state === 'lost') await this.carryOn(status.job_id);
    if (status.state === 'done' || status.state === 'failed') await this.tryElsewhere(status);
    return this.view(status, limitMs);
  }

  /**
   * A job lost while a follow-up this bridge sent had no result: its worker vanished before the
   * node noticed, and only that worker had the workspace. The turn goes on in a new job, as `send`
   * does when the node says so at once, and the view names it.
   */
  private async carryOn(jobId: string): Promise<void> {
    // The follow-up may have been sent, or carried on already, by another bridge on this journal.
    this.reload();
    const entry = this.started.get(jobId);
    if (entry === undefined || entry.followups.size === 0) return;
    let latest: Verified | null;
    try {
      latest = await this.latest(entry);
    } catch (thrown) {
      // A node that alters results is reported by `result`; it gets no new job from here.
      if (thrown instanceof NectaryError && (thrown.code === 'bad_signature' || thrown.code === 'hash_mismatch')) return;
      throw thrown;
    }
    if (latest === null || !goesOn(latest.payload)) return;
    const seq = latest.payload.seq + 1;
    const pending = entry.followups.get(seq);
    if (pending === undefined) return;
    await this.restart(entry, latest, seq, pending.text);
  }

  /**
   * A job ended by a worker the queen had already taken out: its result is refused, so that attempt
   * counts as lost and the ones left go on in a new job, which the view names. Only what ended after
   * the worker was seen taken out: a result read and used before that is not made again by itself.
   */
  private async tryElsewhere(status: JobStatus): Promise<void> {
    if (this.takenOut.size === 0) return;
    this.reload();
    const entry = this.started.get(status.job_id);
    if (entry === undefined || entry.followups.size > 0 || entry.restartedAs !== undefined) return;
    const { job } = entry;
    const attempts = job.attempts - status.attempts_used;
    if (attempts < 1 || this.accepted.every((worker) => job.workers.deny.includes(worker))) return;
    const envelopes = await this.call('read the results', () => this.link.results(job.job_id));
    const last = envelopes.at(-1);
    if (last === undefined) return;
    let worker: KeyId;
    try {
      const opened = open(last);
      if (opened.kind !== 'sealed_result') return;
      // Of this very job: a result of another one, stored under this, says nothing of who ended it.
      if (opened.payload.job_id !== job.job_id || opened.payload.job_sha256 !== entry.sha256) return;
      ({ worker } = opened.payload);
    } catch {
      // Altered on the way: `result` says so, and it is no reason for a new job.
      return;
    }
    const since = this.takenOut.get(worker);
    if (since === undefined || status.since_ms < since) return;
    await this.replace(entry, 0, '', () => this.again(entry, { run: job.run, inputs: job.inputs, attempts }, entry.refs));
  }

  /**
   * Returns once the job is settled, or after `maxMs` with `settled: false`. Each node call is
   * bounded, so a long wait is a loop of short ones; the state always comes from `status`, and
   * events only say when to read it again.
   */
  async wait(jobId: string, maxMs = DEFAULT_WAIT_MS): Promise<WaitAnswer> {
    const until = this.clock.nowMs() + maxMs;
    for (;;) {
      const cursor = this.cursor;
      const view = await this.statusWithin(jobId, this.callMs);
      const left = until - this.clock.nowMs();
      if (isSettled(view.state) || left <= 0) return { ...view, settled: isSettled(view.state) };
      const events = await this.call('wait for events', () => this.link.events(cursor, left), left + this.callMs);
      this.advance(events);
      // A node that answers at once with nothing new is not asked again at once, for as long as the wait lasts.
      if (this.cursor === cursor && events.length > 0) await new Promise<void>((resolve) => this.clock.after(Math.min(1_000, Math.max(0, until - this.clock.nowMs())), resolve));
    }
  }

  /**
   * The jobs this queen started and has not closed, newest first, as it sent them: from its own
   * journal, with no call to the node. What each is doing is `status`'s to say.
   */
  known(): Job[] {
    this.reload();
    return [...this.started.values()].map((entry) => entry.job).sort((a, b) => b.created_at_ms - a.created_at_ms || (a.job_id < b.job_id ? -1 : 1));
  }

  async logs(jobId: string): Promise<LogsAnswer> {
    const status = await this.call('read the job status', () => this.link.status(jobId), this.readMs);
    return {
      job_id: jobId,
      state: status.state,
      phase: status.worker?.progress?.phase ?? null,
      tail: this.tailOf(status),
      last_beat_ms: status.worker?.last_beat_ms ?? null,
    };
  }

  /**
   * The queen's jobs that wait or run, whoever started them, oldest first. One call for the
   * events since `mark` and one for each open job, none retried: for a view that is drawn again
   * soon and must not hold anyone up.
   */
  async open(mark: OpenMark = { cursor: 0, open: [] }): Promise<{ jobs: OpenJob[]; mark: OpenMark; cut?: string }> {
    let cursor = mark.cursor;
    const open = new Set(mark.open);
    let cut: string | undefined;
    for (let round = 1; ; round += 1) {
      const events = await this.link.events(cursor, 0);
      if (events.length === 0) break;
      const from = cursor;
      for (const event of events) {
        cursor = Math.max(cursor, event.cursor);
        if (event.kind === 'submitted' || (event.kind === 'state' && !isSettled(event.to))) open.add(event.job_id);
        else if (event.kind === 'state') open.delete(event.job_id);
      }
      // Each answer must bring the cursor on: a node that gives the same events again would be asked for ever.
      if (cursor === from) {
        cut = 'the node gave the same events twice, so the list may lack the newest jobs';
        break;
      }
      if (round === MAX_OPEN_ROUNDS) {
        cut = `there were more events than ${MAX_OPEN_ROUNDS} calls read, so the list may lack the newest jobs; the next call goes on from here`;
        break;
      }
    }
    const looked = [...open].slice(0, MAX_OPEN_JOBS);
    if (open.size > looked.length) cut = `${cut === undefined ? '' : `${cut}; `}${open.size - looked.length} more jobs may be open than the ${MAX_OPEN_JOBS} looked at`;
    const statuses = await Promise.all(
      looked.map((jobId) =>
        this.link.status(jobId).catch((thrown: unknown) => {
          // Closed and pruned since: not open.
          if (thrown instanceof NectaryError && thrown.code === 'not_found') return null;
          throw thrown;
        }),
      ),
    );
    const jobs = statuses.flatMap((status) => {
      if (status === null || isSettled(status.state)) return [];
      const opened = this.opened(status);
      const lines = this.tailOf(status).split('\n').map(oneLine);
      return [{ job_id: status.job_id, state: status.state, ...explain(opened, null, null, opened.unsigned), last_line: lines.filter((line) => line.trim() !== '').at(-1) ?? '' }];
    });
    // Those not looked at stay in the mark: the next call takes them first.
    return { jobs, mark: { cursor, open: [...jobs.map((job) => job.job_id), ...[...open].slice(MAX_OPEN_JOBS)] }, ...(cut === undefined ? {} : { cut }) };
  }

  /**
   * What the work last printed. A sealed job's lines open with the queen's keys alone, so also for
   * a job another bridge of the queen started.
   */
  private tailOf(status: JobStatus): string {
    return this.opened(status).worker?.progress?.tail ?? '';
  }

  private opened(status: JobStatus): ReturnType<typeof openStatus> {
    return openStatus(status, this.secrets);
  }

  private async view(status: JobStatus, limitMs = this.readMs): Promise<JobView> {
    let last: ClearResult | null = null;
    let bad: string | null = null;
    let aside = 0;
    const entry = this.started.get(status.job_id);
    // A failed job's result says why; a done one's says where the time went.
    if ((status.state === 'failed' || status.state === 'done') && entry !== undefined) {
      try {
        const latest = await this.latest(entry, limitMs);
        last = latest?.payload ?? null;
        aside = latest?.aside.length ?? 0;
      } catch (thrown) {
        if (!(thrown instanceof NectaryError) || (thrown.code !== 'bad_signature' && thrown.code !== 'hash_mismatch')) throw thrown;
        bad = thrown.code;
      }
    }
    const opened = { ...this.opened(status) };
    // Carried on in another job, which the view names: what became of the folder here no longer matters.
    if (entry?.restartedAs !== undefined && opened.kept === null) delete opened.kept;
    const { summary, reason, worker_said, node_said } = explain(opened, last, bad, opened.unsigned, aside);
    const view: JobView = {
      job_id: status.job_id,
      state: status.state,
      summary,
      ...(worker_said === undefined ? {} : { worker_said }),
      ...(node_said === undefined ? {} : { node_said }),
      reason,
      since_ms: status.since_ms,
      in_state_ms: status.in_state_ms,
      attempts_used: status.attempts_used,
      timeline: status.timeline,
    };
    if (status.worker !== undefined) view.worker = status.worker.worker;
    if (status.kept !== undefined && status.kept !== null) view.kept = status.kept;
    if (aside > 0) view.set_aside = aside;
    if (entry?.restartedAs !== undefined) view.restarted_as = entry.restartedAs;
    // Not of a closed one: the bridge forgets the job, and a second close answers as the first.
    if (entry?.job.run.kind === 'agent' && status.state !== 'closed') view.context = [...(entry.job.run.context ?? [])];
    return view;
  }

  private advance(events: NodeEvent[]): void {
    for (const event of events) this.cursor = Math.max(this.cursor, event.cursor);
  }

  // ---- result and files --------------------------------------------------------------------------

  async result(jobId: string): Promise<ResultView> {
    const entry = this.mustKnow(jobId);
    const latest = await this.latest(entry);
    if (latest === null) {
      const status = await this.call('read the job status', () => this.link.status(jobId));
      throw new NectaryError('state_conflict', `no result yet: the job is ${status.state}`, { details: { state: status.state } });
    }
    const result = latest.payload;
    const names = shownNames(result.files.map((file) => file.name));
    const view: ResultView = {
      job_id: result.job_id,
      seq: result.seq,
      status: result.status,
      summary: [
        result.reason === undefined ? 'Done.' : `${result.status}: ${reasonWords(result.reason)}.`,
        timeWords(result),
        latest.aside.length === 0 ? '' : asideCount(latest.aside.length),
      ]
        .filter((part) => part !== '')
        .join(' '),
      ...(latest.aside.length === 0 ? {} : { set_aside: latest.aside }),
      message: manyLines(result.message),
      files: result.files.map((file, index) => ({ ...file, name: names[index]! })),
      refs: saidWithin(result.refs) as Result['refs'],
      worker: result.worker,
      claimed: saidWithin(result.claimed) as Result['claimed'],
      timings: result.timings,
      started_at_ms: result.started_at_ms,
      finished_at_ms: result.finished_at_ms,
    };
    if (result.reason !== undefined) view.reason = result.reason;
    if (result.exit_code !== undefined) view.exit_code = result.exit_code;
    return view;
  }

  /**
   * A file of the job's latest result, in memory. Its bytes are checked against the hash the worker
   * signed. `too_large`, before anything is fetched, past `maxBytes`: `saveFile` takes any size.
   */
  async getFile(jobId: string, name: string, maxBytes = Number.POSITIVE_INFINITY): Promise<FileAnswer> {
    const { file, ref } = await this.fileOf(jobId, name);
    if (file.size > maxBytes) {
      throw new NectaryError('too_large', `${name} is ${file.size} bytes, more than is returned as text: give save_to`, { details: { limit: maxBytes } });
    }
    const draft = await this.download(file, ref, () => memoryDraft());
    return { ...file, bytes: draft.body() as Uint8Array };
  }

  /**
   * The same file, written to `path` as it comes; it takes that name only once it is whole and checked.
   * A file already at `path` is replaced only with `overwrite`; without it the call is refused,
   * `state_conflict`, also when that file appeared while this one came. A link at `path` is never
   * written through: with `overwrite` it is the link that is replaced.
   */
  async saveFile(jobId: string, name: string, path: string, overwrite = false): Promise<Omit<FileAnswer, 'bytes'>> {
    const { file, ref } = await this.fileOf(jobId, name);
    const temp = `${path}.${toHex(this.random.bytes(4))}.part`;
    const writer = await this.download(file, ref, () => new FileWriter(temp, 0o666));
    try {
      if (overwrite) writer.keep(path);
      else takeName(temp, path);
      return file;
    } finally {
      writer.drop();
    }
  }

  private async fileOf(jobId: string, name: string): Promise<{ file: Omit<FileAnswer, 'bytes'>; ref: BlobRef | undefined }> {
    const entry = this.mustKnow(jobId);
    const latest = await this.latest(entry);
    const files = latest?.payload.files ?? [];
    // As `result` shows it. Its own name does too, for whoever read it from the result itself.
    const shown = shownNames(files.map((candidate) => candidate.name));
    const at = shown.includes(name) ? shown.indexOf(name) : files.findIndex((candidate) => candidate.name === name);
    const file = files[at];
    if (latest === null || file === undefined) throw new NectaryError('not_found', `the latest result has no file ${name}`, { details: { name } });
    return { file: { ...file, name: shown[at]! }, ref: latest.refs.get(file.name) };
  }

  /** Into a new `place` at each try, so a line cut on the way leaves nothing in the next one. */
  private async download<T extends Pick<Draft, 'write' | 'finish' | 'drop'>>(file: Omit<FileAnswer, 'bytes'>, ref: BlobRef | undefined, place: () => T): Promise<T> {
    const got = await this.call('download a file', async () => {
      const stored = await this.link.getBlob(ref?.stored ?? file.sha256);
      const to = place();
      let size = 0;
      const write = (bytes: Uint8Array): void => {
        size += bytes.length;
        if (size <= file.size) to.write(bytes);
      };
      try {
        // A sealed file that does not open is as wrong as one with other bytes: neither is handed on.
        let opens = true;
        if (ref === undefined) for await (const chunk of arriving(stored)) write(chunk);
        else opens = await openArriving(ref, stored, write);
        if (opens && size === file.size && to.finish() === file.sha256) return to;
        to.drop();
        return null;
      } catch (thrown) {
        to.drop();
        throw thrown;
      }
    }, null);
    // Out of the call, which would ask again: a node that alters a file is told of at once.
    if (got !== null) return got;
    throw new NectaryError('hash_mismatch', `the node's copy of ${file.name} is not what the worker signed`, { details: { name: file.name, sha256: file.sha256 } });
  }

  /**
   * The highest-seq result that verifies, the last to arrive among equals. Each stored result is
   * checked by itself: one that does not verify, or is of a worker the queen does not accept, is
   * left aside and named, and does not hide the work of another. With none that verifies, the first
   * fault is the answer; and so is the last one while the latest follow-up sent has no result that
   * verifies.
   */
  private async latest(entry: Started, limitMs = this.readMs): Promise<Verified | null> {
    const envelopes = await this.call('read the results', () => this.link.results(entry.job.job_id), limitMs);
    let best: Omit<Verified, 'aside'> | null = null;
    const faults: NectaryError[] = [];
    for (const envelope of envelopes) {
      let verified: Omit<Verified, 'aside'>;
      try {
        verified = this.verify(entry, envelope);
      } catch (thrown) {
        if (!(thrown instanceof NectaryError)) throw thrown;
        faults.push(thrown);
        continue;
      }
      if (best === null || verified.payload.seq >= best.payload.seq) best = verified;
    }
    if (best === null) {
      if (faults.length > 0) throw faults[0]!;
      return null;
    }
    // A turn this queen asked for, with no answer that verifies and one that does not: the older
    // result is not handed over as if it were the answer.
    const asked = Math.max(0, ...entry.followups.keys());
    if (faults.length > 0 && best.payload.seq < asked) throw faults.at(-1)!;
    return { ...best, aside: faults.map((fault) => `${fault.code}: ${fault.message}`) };
  }

  /** Whether this queen sent follow-up `seq` of the job, by this bridge or another on its journal. */
  private sent(entry: Started, seq: number): boolean {
    const known = () => entry.followups.has(seq) || [...entry.restarts.keys()].some((key) => key.startsWith(`${seq}\u0000`));
    if (known()) return true;
    this.reload();
    return known();
  }

  private verify(entry: Started, envelope: Envelope): Omit<Verified, 'aside'> {
    const opened = openResult(envelope, this.secrets.jobKey(entry.job.job_id));
    const { payload, sha256, refs } = opened;
    if (payload.job_id !== entry.job.job_id || payload.job_sha256 !== entry.sha256) {
      throw new NectaryError('hash_mismatch', 'a result of the job answers another job');
    }
    // A result past the first answers a follow-up: one nobody sent is a worker's own turn, and the highest seq would win.
    if (payload.seq > 0 && !this.sent(entry, payload.seq)) {
      throw new NectaryError('hash_mismatch', `a result answers follow-up ${payload.seq} of the job, which this queen never sent`);
    }
    // Every message of a job names the one before it: a result answers the follow-up sent with its seq.
    const sent = entry.followups.get(payload.seq);
    if (opened.followup_sha256 !== null && sent !== undefined && opened.followup_sha256 !== payloadSha(sent.envelope)) {
      throw new NectaryError('hash_mismatch', 'a result of the job answers another follow-up than the one sent');
    }
    if (!this.accepted.includes(payload.worker) || entry.job.workers.deny.includes(payload.worker)) {
      throw new NectaryError('bad_signature', `a result is signed by ${workerName(payload.worker)}, which is no worker of this queen`, {
        details: { worker: payload.worker },
      });
    }
    return { payload, sha256, refs };
  }

  // ---- send --------------------------------------------------------------------------------------

  /**
   * More instructions for an agent job that ended, done or failed, to the worker that keeps its workspace. When that worker
   * is gone, a new job carries on with the same inputs, the last result's files under
   * `previous/`, and every instruction so far: the queen gets an answer either way.
   */
  async send(jobId: string, text: string): Promise<SendAnswer> {
    const entry = this.mustKnow(jobId);
    if (entry.job.run.kind !== 'agent') throw new NectaryError('state_conflict', 'only an agent job takes a follow-up: start the command again');
    const latest = await this.latest(entry);
    if (latest === null || !goesOn(latest.payload)) {
      const { state } = await this.call('read the job status', () => this.link.status(jobId));
      const why = state === 'failed' ? 'the job was refused before its work began, so there is nothing to go on from: start it again' : `a follow-up continues a job that ended; this one is ${state}`;
      throw new NectaryError('state_conflict', why, { details: { state } });
    }
    // The same text as the follow-up sent last is a repeat of that call, even once its result
    // is in: a queen that lost the answer must not start a second turn by asking again.
    const lastSent = [...entry.followups.entries()].sort(([a], [b]) => b - a)[0];
    if (lastSent !== undefined && lastSent[1].text === text && lastSent[0] <= latest.payload.seq) {
      return { job_id: jobId, seq: lastSent[0], restarted: false };
    }
    const seq = latest.payload.seq + 1;
    const restartKey = `${seq}\u0000${text}`;
    const restarted = entry.restarts.get(restartKey);
    if (restarted !== undefined) return restarted;

    const earlier = entry.followups.get(seq);
    if (latest.payload.status !== 'done' && earlier?.text !== text) {
      // A failed result may be of a worker that gave the job back: another has it by now, or will. Asked before the
      // follow-up is noted, or one that was refused here would be carried on later.
      const { state } = await this.call('read the job status', () => this.link.status(jobId));
      if (state !== 'failed') throw new NectaryError('state_conflict', `a follow-up continues a job that ended; this one is ${state}`, { details: { state } });
    }
    const envelope =
      earlier !== undefined && earlier.text === text
        ? earlier.envelope
        : signFollowup(
            {
              job_id: jobId,
              queen: this.key.id,
              seq,
              prev_result: latest.sha256,
              instructions: text,
              expires_at_ms: this.clock.nowMs() + this.expiresInMs,
            },
            this.key,
            this.secrets,
            this.random,
          );
    entry.followups.set(seq, { text, envelope });
    if (earlier?.envelope !== envelope) this.persist();
    try {
      await this.call('send the follow-up', () => this.link.followup(envelope));
      return { job_id: jobId, seq, restarted: false };
    } catch (thrown) {
      if (!(thrown instanceof NectaryError) || thrown.code !== 'worker_lost') throw thrown;
    }
    return this.restart(entry, latest, seq, text);
  }

  /**
   * A new job that carries on from `last` with every instruction so far and `text`, the follow-up
   * at `seq` that the old worker will never answer. Once it is submitted the follow-up is dropped
   * from the old job, so it is neither restarted again nor counted twice.
   */
  private restart(entry: Started, last: Verified, seq: number, text: string): Promise<SendAnswer> {
    return this.replace(entry, seq, text, () => this.successor(entry, last, seq, text));
  }

  /** Submits the new job that takes the place of `entry`, made once for each seq and text. */
  private async replace(entry: Started, seq: number, text: string, build: () => Started): Promise<SendAnswer> {
    const key = `${seq}\u0000${text}`;
    const done = entry.restarts.get(key);
    if (done !== undefined) return done;
    // Made under the journal's lock, over what is on disk: two bridges that find the job lost at
    // the same time submit the same new job, never one each.
    const make = (): Started => {
      this.reload();
      const known = entry.successors.get(key);
      if (known !== undefined) return known;
      const made = build();
      entry.successors.set(key, made);
      this.started.set(made.job.job_id, made);
      this.persist();
      return made;
    };
    const next = this.journal === null ? make() : this.journal.locked(make);
    await this.call('submit the job', () => this.link.submit(next.envelope));
    const answer: SendAnswer = { job_id: next.job.job_id, seq: 0, restarted: true };
    entry.restarts.set(key, answer);
    entry.followups.delete(seq);
    entry.restartedAs = answer.job_id;
    this.persist();
    return answer;
  }

  private successor(entry: Started, last: Verified, seq: number, text: string): Started {
    const run = entry.job.run;
    if (run.kind !== 'agent') throw new NectaryError('state_conflict', 'only an agent job takes a follow-up');
    const said = [...entry.followups.entries()]
      .filter(([earlier]) => earlier < seq)
      .sort(([a], [b]) => a - b)
      .map(([, followup]) => followup.text);
    const instructions = [run.instructions, ...said, text].join('\n\n');
    const kept = entry.job.inputs.filter((input) => input.path !== PREVIOUS_DIR && !input.path.startsWith(`${PREVIOUS_DIR}/`));
    const previous: Input[] = last.payload.files.map((file) => ({
      kind: 'blob',
      sha256: file.sha256,
      size: file.size,
      path: `${PREVIOUS_DIR}/${file.name}`,
    }));
    // The files of the last result go on as the worker sealed them: the node has those blobs.
    const refs = new Map(entry.refs);
    for (const file of last.payload.files) {
      const ref = last.refs.get(file.name);
      if (ref !== undefined && !refs.has(file.sha256)) refs.set(file.sha256, ref);
    }
    if (kept.length + previous.length > MAX_INPUTS) {
      throw new NectaryError('too_large', 'the job and its last result have more files than a job may carry', {
        details: { limit: MAX_INPUTS },
      });
    }
    return this.again(entry, { run: { ...run, instructions }, inputs: [...kept, ...previous], attempts: entry.job.attempts }, refs);
  }

  /** A new job with the needs of `entry`, for the workers accepted now. */
  private again(entry: Started, what: Pick<Job, 'run' | 'inputs' | 'attempts'>, refs: Map<string, BlobRef>): Started {
    const { needs, workers } = entry.job;
    const draft: JobDraft = {
      job_id: toHex(this.random.bytes(16)),
      queen: this.key.id,
      created_at_ms: this.clock.nowMs(),
      expires_at_ms: this.clock.nowMs() + this.expiresInMs,
      ...what,
      needs,
      workers: { allow: this.allowed(workers.deny), deny: workers.deny },
    };
    // The new job's blobs are the old job's and the result's: the node has them, unless closed.
    return this.sealed(draft, entry.blobs, refs);
  }

  // ---- stop, close, workers ----------------------------------------------------------------------

  async stop(jobId: string, reason = ''): Promise<JobView> {
    const envelope = seal('cancel', { job_id: jobId, queen: this.key.id, reason }, this.key);
    await this.call('cancel the job', () => this.link.cancel(envelope));
    return this.status(jobId);
  }

  /**
   * The node may delete the job's results and files. The bridge forgets the job: its envelope,
   * request ids and the input bytes no other job uses. Nothing of it can be read afterwards.
   */
  async close(jobId: string): Promise<JobView> {
    await this.call('close the job', () => this.link.close(jobId));
    const view = await this.status(jobId);
    if (this.started.has(jobId)) {
      this.forget(jobId);
      const journal = this.journal;
      if (journal !== null) {
        journal.locked(() => {
          // After the merge every bridge's jobs are known here, so bytes another one uses stay.
          this.persist();
          journal.dropBlobs(this.blobsInUse());
        });
      }
    }
    return view;
  }

  /** What an entry left aside names counts too: it may be all that is left of a job. */
  private blobsInUse(): Set<string> {
    const kept = new Set<string>();
    for (const entry of this.started.values()) for (const sha256 of entry.blobs.keys()) kept.add(sha256);
    for (const { job } of this.unread.values()) if (Array.isArray(job?.blobs)) for (const sha256 of job.blobs) kept.add(String(sha256));
    return kept;
  }

  private forget(jobId: string): void {
    this.drop(jobId);
    if (!this.forgotten.includes(jobId)) this.forgotten.push(jobId);
    this.forgotten = this.forgotten.slice(-MAX_FORGOTTEN);
  }

  private drop(jobId: string): void {
    this.started.delete(jobId);
    for (const [requestId, entry] of this.requests) if (entry.job.job_id === jobId) this.requests.delete(requestId);
    for (const entry of this.started.values()) {
      for (const [key, next] of entry.successors) if (next.job.job_id === jobId) entry.successors.delete(key);
    }
  }

  /** The accepted workers and what each offers now, including those the node has never seen. */
  async workers(): Promise<WorkerView[]> {
    return this.workersWithin(this.readMs);
  }

  /**
   * Workers that say at the node that they work for this queen, and that it has not accepted: none of them gets a
   * job. It is their word, carried by the node, so whoever accepts one compares its key with what its machine printed.
   */
  async asking(): Promise<Array<{ worker: KeyId; key: string; online: boolean; accept: string }>> {
    const seen = await this.call('list the workers', () => this.link.workers(), this.readMs);
    return seen
      .filter(({ worker }) => isKeyId(worker) && !this.accepted.includes(worker))
      .map(({ worker, online }) => ({ worker, key: fingerprint(worker), online: online === true, accept: `nectary accept ${fingerprint(worker)}` }));
  }

  private async workersWithin(limitMs: number): Promise<WorkerView[]> {
    const seen = await this.call('list the workers', () => this.link.workers(), limitMs);
    const names = this.names();
    return this.accepted.map((worker) => {
      const known = seen.find((one) => one.worker === worker);
      const name = names[worker] === undefined ? `worker ${fingerprint(worker)}` : `${said(names[worker], 40)}, worker ${fingerprint(worker)},`;
      if (known === undefined) {
        return {
          worker,
          name,
          online: false,
          last_seen_ms: null,
          free_slots: 0,
          kinds: [],
          adapters: [],
          paused: [],
          summary: `${name} has never reached the node.`,
        };
      }
      const ago = duration(this.clock.nowMs() - known.last_seen_ms);
      // Adapter names are a worker's too, but of a shape that holds no sentence: letters, digits and dashes, 32 at most.
      const runs = [...known.kinds, ...known.adapters.map((adapter) => `adapter ${adapter}`)].join(', ') || 'nothing';
      const paused = (known.paused ?? []).map((pause) => ({ ...pause, ...(pause.models === undefined ? {} : { models: pause.models.map((model) => said(model, 128)) }) }));
      const pauses = paused.map((pause) => ` ${this.pauseWords(pause, known.adapters.includes(pause.adapter))}.`).join('');
      // Only the fields the bridge knows, and each text of the worker's cleaned and cut.
      const resources = known.resources === undefined ? undefined : { ...known.resources, ...(known.resources.gpus === undefined ? {} : { gpus: known.resources.gpus.map((gpu) => ({ model: said(gpu.model, 128), memory_mb: gpu.memory_mb })) }) };
      const agent_tools = known.agent_tools?.map((tool) => said(tool, 256));
      const models = known.models === undefined ? undefined : Object.fromEntries(Object.entries(known.models).map(([adapter, names]) => [adapter, [names].flat().map((model) => said(model, 128))]));
      const image_notes = known.image_notes === undefined ? undefined : said(known.image_notes);
      const declared = [
        ...(resources?.gpus ?? []).map((gpu) => `GPU ${gpu.model} with ${gpu.memory_mb} MB`),
        ...Object.entries(models ?? {}).map(([adapter, names]) => `adapter ${adapter} has ${names.join(', ')}`),
        ...paused.flatMap(({ adapter, models: out }) => (out === undefined || !known.adapters.includes(adapter) ? [] : [`paused of ${adapter}: ${out.join(', ')}`])),
        ...(image_notes === undefined ? [] : [`default image: ${image_notes}`]),
        ...(agent_tools === undefined || agent_tools.length === 0 ? [] : [`its agents may run: ${agent_tools.join(', ')}`]),
      ].join('; ');
      const summary = known.online
        ? `${name} is online with ${known.free_slots} free slot(s); runs ${runs}.${machineWords(known.resources)}${known.caches === true ? ' A job in Docker finds again the folders it names in needs.caches.' : ''}${known.docker === true ? ' A job in Docker that says needs.docker gets a Docker of its own.' : ''}${known.any_image === true ? ' A command job may name any public image, pinned by digest.' : ''}${known.setup === undefined ? '' : known.setup === 'any' ? ' A job in Docker may bring a setup, and it is run.' : ' A job in Docker may bring a setup: a new one waits until its owner has read it and said yes.'}${egressWords(known.egress)}${limitWords(known.limits)}${(known.env ?? []).length === 0 ? '' : ' A command job there finds the variables under env, which its owner lends: their values stay there.'}${pauses}${declared === '' ? '' : ' What it declares of itself (cards, models, default image, what its agents may run) is under worker_said.'}`
        : `${name} is offline, last seen ${ago} ago.`;
      return {
        worker,
        name,
        online: known.online,
        last_seen_ms: known.last_seen_ms,
        free_slots: known.free_slots,
        kinds: known.kinds,
        adapters: known.adapters,
        paused,
        ...(resources === undefined ? {} : { resources }),
        ...(agent_tools === undefined ? {} : { agent_tools }),
        ...(models === undefined ? {} : { models }),
        ...(known.any_image === true ? { any_image: true as const } : {}),
        ...(known.setup === undefined ? {} : { setup: known.setup }),
        ...(known.context === true ? { context: true as const } : {}),
        ...(known.caches === true ? { caches: true as const } : {}),
        ...(known.docker === true ? { docker: true as const } : {}),
        ...(image_notes === undefined ? {} : { image_notes }),
        ...(known.limits === undefined ? {} : { limits: known.limits }),
        ...(known.egress === undefined ? {} : { egress: known.egress }),
        ...(known.env === undefined ? {} : { env: known.env }),
        summary,
        ...(known.online && declared !== '' ? { worker_said: said(declared, 1000) } : {}),
      };
    });
  }

  /** `partly`: the CLI goes on with other models. Which are out is the worker's text: it is in `paused`. */
  private pauseWords(pause: WorkerInfo['paused'][number], partly: boolean): string {
    const what = partly ? `${pause.adapter}, some of its models (in paused)` : pause.adapter;
    const none = partly ? 'no job for them' : `no ${pause.adapter} job`;
    if (pause.why === 'not_logged_in') {
      return `${what}: not logged in on the worker, so it takes ${none} until someone logs it in and restarts the worker`;
    }
    const left = pause.until_ms === null ? '' : ` for another ${duration(Math.max(0, pause.until_ms - this.clock.nowMs()))}`;
    return `${what}: rate limited by its provider, so it takes ${none}${left}`;
  }

  // ---- journal -----------------------------------------------------------------------------------

  /**
   * Writes what this bridge knows over what is on disk now: first it takes in what another bridge
   * on the same journal wrote since, so the write drops nothing of theirs.
   */
  private persist(): void {
    const journal = this.journal;
    if (journal === null) return;
    journal.locked(() => {
      const disk = journal.read();
      if (disk !== null) this.absorb(disk);
      journal.write(this.snapshot());
    });
  }

  private snapshot(): SavedState {
    const jobs: SavedJob[] = [...this.started.values()].map((entry) => {
      const job: SavedJob = {
        envelope: entry.envelope,
        blobs: [...entry.blobs.keys()],
        followups: [...entry.followups.entries()].map(([seq, followup]) => ({ seq, text: followup.text, envelope: followup.envelope })),
        restarts: [...entry.restarts.entries()].map(([key, answer]) => ({ key, answer })),
        successors: [...entry.successors.entries()].map(([key, next]) => ({ key, job_id: next.job.job_id })),
      };
      if (entry.restartedAs !== undefined) job.restarted_as = entry.restartedAs;
      return job;
    });
    jobs.push(...[...this.unread.values()].map(({ job }) => job));
    const requests = [...this.requests.entries()].map(([request_id, entry]) => ({ request_id, job_id: entry.job.job_id }));
    const aside = [...this.unread.values()].map(({ entry }) => ({ id: entry.id, since_ms: entry.since_ms }));
    return { version: 1, jobs, requests, forgotten: [...this.forgotten], ...(aside.length === 0 ? {} : { aside }) };
  }

  /** False, saying so, for a job of a version this bridge does not speak: the next write leaves it out. */
  private speaks(envelope: Envelope): boolean {
    if (SUPPORTED_TYPES.includes(envelope.type)) return true;
    // Unsigned and unchecked: only to name it.
    const said = /"job_id":"([0-9a-f]{32})"/.exec(Buffer.from(String(envelope.payload), 'base64url').toString('utf8'))?.[1];
    this.onProblem(`job ${said ?? '(unknown)'} of the journal is of a version this bridge does not speak (${String(envelope.type)}): left out, start it again`);
    return false;
  }

  /**
   * Takes in a saved state: at start, and before each write, what another bridge on the same
   * journal wrote. A job is never dropped, only added to: restarts, successors and requests are
   * a union (this bridge's own win a clash); a follow-up comes back unless a restart has taken
   * it over; a job either closed is forgotten by both. Every saved envelope is checked again: a
   * journal is a file anyone with access could edit.
   */
  private absorb(state: SavedState): void {
    const saved = { ...state, jobs: state.jobs.filter((job) => this.speaks(job.envelope)) };
    const closedThere = saved.jobs.filter((job) => job.closed === true).flatMap((job) => jobIdOr(job.envelope));
    // What the other bridge forgot and this one did not goes before this one's own, which are newer.
    const theirs = [...new Set([...(saved.forgotten ?? []), ...closedThere])].filter((jobId) => !this.forgotten.includes(jobId));
    for (const jobId of theirs) this.drop(jobId);
    this.forgotten = [...theirs, ...this.forgotten].slice(-MAX_FORGOTTEN);
    const gone = new Set(this.forgotten);
    // One no longer in the journal was removed, here or through another bridge: this one does not write it back.
    const there = new Set(saved.jobs.map((job) => JSON.stringify(job)));
    for (const key of this.unread.keys()) if (!there.has(key)) this.unread.delete(key);
    const since = new Map((Array.isArray(saved.aside) ? saved.aside : []).map((entry) => [entry?.id, entry?.since_ms]));
    let found = 0;
    for (const job of saved.jobs) {
      try {
        this.absorbJob(job, gone);
      } catch (thrown) {
        // A journal of another queen is the wrong key or the wrong directory, not a bad record: nothing is written into it.
        if (thrown instanceof NectaryError && thrown.details.queen !== undefined) throw thrown;
        if (this.setAside(job, thrown, since)) found += 1;
      }
    }
    if (found > 0) {
      this.onProblem(`${found} ${found === 1 ? 'entry' : 'entries'} of the journal could not be checked and ${found === 1 ? 'is' : 'are'} left aside; the other jobs go on. The command "aside" says which and why`);
    }
    for (const job of saved.jobs) {
      const entry = this.unread.has(JSON.stringify(job)) ? undefined : this.started.get(jobIdOf(job.envelope));
      if (entry === undefined) continue;
      for (const successor of job.successors) {
        const next = this.started.get(successor.job_id);
        if (next !== undefined && !entry.successors.has(successor.key)) entry.successors.set(successor.key, next);
      }
    }
    for (const request of saved.requests) {
      const entry = this.started.get(request.job_id);
      if (entry !== undefined && !this.requests.has(request.request_id)) this.requests.set(request.request_id, entry);
    }
  }

  /** Keeps an entry that could not be checked as it is. True the first time: the bridge goes on with the rest. */
  private setAside(job: SavedJob, thrown: unknown, since: ReadonlyMap<string, number>): boolean {
    const key = JSON.stringify(job);
    if (this.unread.has(key)) return false;
    // Unsigned and unchecked: only to name it.
    const named = /"job_id":"([0-9a-f]{32})"/.exec(Buffer.from(String(job?.envelope?.payload ?? ''), 'base64url').toString('utf8'))?.[1];
    const why = thrown instanceof NectaryError ? `${thrown.code}: ${thrown.message}` : 'it is not an entry of a journal';
    const id = sha256Hex(utf8(key)).slice(0, 12);
    const known = since.get(id);
    this.unread.set(key, { job, entry: { id, job_id: named ?? null, why, since_ms: typeof known === 'number' ? known : this.clock.nowMs() } });
    return true;
  }

  /** The entries of the journal left aside, as it is now. */
  aside(): AsideEntry[] {
    this.reload();
    return [...this.unread.values()].map(({ entry }) => ({ ...entry }));
  }

  /**
   * Takes entries left aside out of the journal for good, with the input bytes nothing else uses.
   * Only when asked: one may be all that is left of a job, when the fault was the key or the disk.
   * `not_found`, and nothing removed, if one of `ids` names no entry left aside: a good one never goes this way.
   */
  removeAside(ids: string[] | 'all'): AsideEntry[] {
    const journal = this.journal;
    if (journal === null) return [];
    return journal.locked(() => {
      this.reload();
      const unknown = ids === 'all' ? [] : ids.filter((id) => ![...this.unread.values()].some(({ entry }) => entry.id === id));
      if (unknown.length > 0) throw new NectaryError('not_found', `no entry left aside has the id ${unknown.join(', ')}`, { details: { ids: unknown } });
      const removed: AsideEntry[] = [];
      for (const [key, { entry }] of this.unread) {
        if (ids !== 'all' && !ids.includes(entry.id)) continue;
        this.unread.delete(key);
        removed.push(entry);
      }
      if (removed.length === 0) return removed;
      // Not `persist`, which would first take them in again from the disk.
      journal.write(this.snapshot());
      journal.dropBlobs(this.blobsInUse());
      return removed;
    });
  }

  /** One saved job, checked again: a journal is a file anyone with access could edit. Throws for one that does not hold. */
  private absorbJob(job: SavedJob, gone: ReadonlySet<string>): void {
    {
      const head = jobHeadOf(job.envelope);
      if (gone.has(head.job_id)) return;
      if (head.queen !== this.key.id || job.envelope.key !== this.key.id) {
        throw new NectaryError('bad_request', `the journal holds job ${head.job_id} of another queen`, {
          details: { job_id: head.job_id, queen: head.queen },
        });
      }
      const { job: payload, sha256, refs } = openJob(job.envelope, this.secrets);
      if (payload.queen !== this.key.id) {
        throw new NectaryError('bad_request', `the journal holds job ${payload.job_id} of another queen`, {
          details: { job_id: payload.job_id, queen: payload.queen },
        });
      }
      // Before anything of the entry is taken: a job is known whole or left aside whole.
      for (const followup of job.followups) checkFollowup(followup.envelope);
      let entry = this.started.get(payload.job_id);
      if (entry === undefined) {
        const blobs = new Map<string, Body>();
        for (const hash of job.blobs) {
          const body = this.journal!.getBlob(hash);
          if (body !== null && hashBody(body) === hash) blobs.set(hash, body);
        }
        entry = { job: payload, envelope: job.envelope, sha256, blobs, refs, ...fresh() };
        this.started.set(payload.job_id, entry);
      }
      for (const restart of job.restarts) if (!entry.restarts.has(restart.key)) entry.restarts.set(restart.key, restart.answer);
      for (const followup of job.followups) {
        const taken = entry.restarts.has(`${followup.seq}\u0000${followup.text}`);
        if (!taken && !entry.followups.has(followup.seq)) entry.followups.set(followup.seq, { text: followup.text, envelope: followup.envelope });
      }
      for (const [key] of entry.restarts) {
        const seq = Number(key.slice(0, key.indexOf('\u0000')));
        if (entry.followups.get(seq)?.text === key.slice(key.indexOf('\u0000') + 1)) entry.followups.delete(seq);
      }
      if (entry.restartedAs === undefined && job.restarted_as !== undefined) entry.restartedAs = job.restarted_as;
    }
  }

  /** What another bridge on the same journal started since this one last looked. */
  private reload(): void {
    const saved = this.journal?.read() ?? null;
    if (saved !== null) this.takeIn(saved);
  }

  /** `absorb`, and the date of an entry first left aside now put on the disk, so that the next bridge knows it. */
  private takeIn(saved: SavedState): void {
    this.absorb(saved);
    const dated = new Set((Array.isArray(saved.aside) ? saved.aside : []).map((entry) => entry?.id));
    if ([...this.unread.values()].every(({ entry }) => dated.has(entry.id))) return;
    try {
      this.persist();
    } catch {
      // Only a date is lost: the journal is busy, or its disk is full, and whoever writes to it next says so.
    }
  }

  // ---- plumbing ----------------------------------------------------------------------------------

  private mustKnow(jobId: string): Started {
    let entry = this.started.get(jobId);
    if (entry === undefined) {
      this.reload();
      entry = this.started.get(jobId);
    }
    if (entry === undefined && this.forgotten.includes(jobId)) {
      throw new NectaryError('not_found', 'the job was closed: its results and files are gone', { details: { job_id: jobId } });
    }
    if (entry === undefined) {
      throw new NectaryError('not_found', 'this bridge did not start the job, so it cannot check its results', {
        details: { job_id: jobId },
      });
    }
    return entry;
  }

  /**
   * Calls the node, again and again while the retry rule allows. Every call the bridge makes is
   * safe to repeat. The queen sees an error only after the cap: the node's own, or `unavailable`
   * when it never answered.
   *
   * `limitMs` is the whole time it may take, the waits between tries included: past it the bridge says
   * so, and since when the node is silent, in place of trying on. null for the bytes of a file, which
   * take as long as they are; there the tries are still counted and each wait still capped. A wait
   * the node asks for (`retry_after_s`) is never longer than the retry rule's longest.
   */
  private async call<T>(what: string, fn: () => Promise<T>, limitMs: number | null = this.callMs): Promise<T> {
    this.readWorkers();
    const from = this.clock.nowMs();
    const until = limitMs === null ? Infinity : from + limitMs;
    for (let retry = 1; ; retry += 1) {
      let failure: NectaryError | typeof NO_REPLY;
      try {
        const answer = await this.inTime(fn(), until - this.clock.nowMs());
        this.answeredAtMs = this.clock.nowMs();
        return answer;
      } catch (thrown) {
        failure = thrown instanceof NectaryError && thrown !== LATE ? thrown : NO_REPLY;
        if (failure !== NO_REPLY) this.answeredAtMs = this.clock.nowMs();
        if (failure !== NO_REPLY && isMisshapen(failure)) throw failure;
      }
      const asked = retryDelayMs(retry, failure, this.random.float(), this.retry);
      const delay = asked === null ? null : Math.min(asked, this.retry.maxMs);
      const now = this.clock.nowMs();
      if (delay !== null && now + delay < until) {
        await new Promise<void>((resolve) => this.clock.after(delay, resolve));
        continue;
      }
      // Out of tries with the node's own answer: that answer. Out of time, or never answered: the bridge says which.
      if (delay === null && failure !== NO_REPLY) throw failure;
      const spent = `${retry} ${retry === 1 ? 'try' : 'tries'} in ${duration(now - from)}`;
      if (failure === NO_REPLY) {
        throw new NectaryError('unavailable', `the node did not answer when the bridge tried to ${what}: ${spent}; ${this.silence(now)}`, { details: { tries: retry, waited_ms: now - from } });
      }
      const wait = failure.retryAfterS === null ? '' : ` and asked to wait ${duration(Math.round(failure.retryAfterS * 1000))}`;
      throw new NectaryError(failure.code, `the bridge stopped trying to ${what} at its limit of ${duration(limitMs ?? 0)}: ${spent}, and the node answered ${failure.code} each time${wait}`, {
        details: { tries: retry, waited_ms: now - from },
        retryAfterS: Math.min(failure.retryAfterS ?? 0, this.retry.maxMs / 1000),
      });
    }
  }

  /** Since when the node says nothing, for whoever is told it does not answer. */
  private silence(now: number): string {
    if (this.answeredAtMs === null) return `it has not answered this bridge since it started, ${duration(now - this.bornAtMs)} ago`;
    return `its last answer was ${duration(now - this.answeredAtMs)} ago`;
  }

  /** `promise`, or `LATE` thrown once `ms` have passed: a call that hangs does not hold its caller past the limit. */
  private inTime<T>(promise: Promise<T>, ms: number): Promise<T> {
    if (ms === Infinity) return promise;
    return new Promise<T>((resolve, reject) => {
      const cancel = this.clock.after(Math.max(0, ms), () => reject(LATE));
      promise.then(
        (value) => {
          cancel();
          resolve(value);
        },
        (thrown: unknown) => {
          cancel();
          reject(thrown);
        },
      );
    });
  }
}

/** The job an envelope of the journal says it is, or none when it cannot be read: such an entry is dealt with where it is checked. */
function jobIdOr(envelope: Envelope): string[] {
  try {
    return [jobIdOf(envelope)];
  } catch {
    return [];
  }
}

/** Thrown inside the bridge when a call to the node ran past its limit: the same as no answer. */
const LATE = new NectaryError('unavailable', 'no answer in time');

/** Gives the finished `temp` the name `path` only if nothing has it: never over a file, never through a link. */
export function takeName(temp: string, path: string): void {
  const taken = (thrown: unknown): NectaryError | null =>
    (thrown as NodeJS.ErrnoException).code === 'EEXIST'
      ? new NectaryError('state_conflict', `${path} is there already: say overwrite to replace it`, { details: { save_to: path } })
      : null;
  try {
    linkSync(temp, path);
  } catch (thrown) {
    const there = taken(thrown);
    if (there !== null) throw there;
    // A disk with no second names for a file: a copy that fails the same way if the name is taken.
    try {
      copyFileSync(temp, path, constants.COPYFILE_EXCL);
    } catch (again) {
      throw taken(again) ?? new NectaryError('bad_request', `cannot write ${path}: ${(again as NodeJS.ErrnoException).code ?? String(again)}`, { details: { save_to: path } });
    }
  }
}

function fresh(): Pick<Started, 'followups' | 'restarts' | 'successors'> {
  return { followups: new Map(), restarts: new Map(), successors: new Map() };
}

function asHashes(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * Said before a job is started, so that nobody learns it from a job that waits: what the worker allows is its owner's
 * to widen, on that machine, and no job can ask for more.
 */
function limitWords(limits: WorkerInfo['limits']): string {
  if (limits === undefined) return '';
  return ` A job there may run for ${duration(limits.max_wall_s * 1000)} at most (needs.max_wall_s ${limits.max_wall_s}) and send back ${sizeWords(limits.max_out_bytes)} (needs.max_out_bytes ${limits.max_out_bytes}): one that asks for more waits, and one that does not say gets ${duration(DEFAULT_WALL_S * 1000)} and ${sizeWords(DEFAULT_OUT_BYTES)}.`;
}

function egressWords(egress: WorkerInfo['egress'] | undefined): string {
  if (egress === undefined) return '';
  if (egress === 'any') return ' A job there may reach any host it names in needs.egress.';
  if (egress.length === 0) return ' A job there has no network: everything it needs goes with it as files, or is in the image.';
  return ' A job there may reach only the hosts under egress, and those it names in needs.egress.';
}

function machineWords(resources: WorkerInfo['resources']): string {
  const { os, arch, gpus = [] } = resources ?? {};
  const parts = [[os, arch].filter((part) => part !== undefined).join(' '), gpus.length === 0 ? '' : `${gpus.length} GPU(s)`].filter((part) => part !== '');
  return parts.length === 0 ? '' : ` Machine: ${parts.join(', ')}.`;
}
