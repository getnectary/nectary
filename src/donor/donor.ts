// The donor loop: claim work, check it, run it, keep the node informed, deliver the result.
//
// Two promises shape it. A job is never run twice: whatever the node offers again (after a lost
// lease, a restart, or a replay), the donor answers from the run it already has. And a donor that
// loses the node loses nothing: the work goes on, the result is kept, and both reach the node once
// it is back.

import {
  asNectaryError,
  NectaryError,
  assertNotExpired,
  DEFAULT_RETRY,
  MAX_TEXT_CHARS,
  NO_REPLY,
  open,
  openAs,
  retryDelayMs,
  seal,
  sha256Hex,
  fromUtf8,
  isSafeRelativePath,
  MAX_RESULT_FILES,
  toHex,
  type Envelope,
  type Followup,
  type Job,
  type KeyId,
  type KeyPair,
  type Reason,
  type ResultDraft,
  type ResultStatus,
  type RetryPolicy,
} from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';
import type { ClaimAnswer, Progress } from '../node/index.ts';
import { NoReply, type NodeLink } from './link.ts';
import { AdapterPauses, type Pause } from './pauses.ts';
import { misfitReason, offerFrom, type Policy } from './policy.ts';
import type { RunHandle, RunOutcome, Runner, Workspace } from './runner.ts';

/** Where a job's workspace comes from, and where it goes when the donor is done with it. */
export interface Workspaces {
  create(jobId: string): Workspace;
  drop(jobId: string): void;
}

/** Something that happened to a job here, for whoever watches the donor. Told as it happens. */
export type DonorEvent = { at_ms: number; job_id: string; project: KeyId } & (
  | { kind: 'started'; seq: number }
  | { kind: 'ended'; seq: number; status: ResultStatus; reason?: Reason; ran_ms: number }
  | { kind: 'refused'; reason: Reason }
  | { kind: 'cancelled' }
);

/** What the donor has in hand now: for its owner, on its own machine. */
export interface DonorSnapshot {
  policy: Policy;
  free_slots: number;
  paused: Pause[];
  jobs: Array<{
    job_id: string;
    project: KeyId;
    kind: Job['run']['kind'];
    phase: Work['phase'];
    seq: number;
    /** When it entered its phase. */
    since_ms: number;
    /** When it last printed; null before it did. */
    output_at_ms: number | null;
    tail: string;
  }>;
}

export interface DonorOptions {
  key: KeyPair;
  link: NodeLink;
  runner: Runner;
  workspaces: Workspaces;
  policy: Policy;
  /** Asked before each claim: the policy its owner changed it to since, or null. */
  newPolicy?: () => Policy | null;
  onEvent?: (event: DonorEvent) => void;
  clock: Clock;
  random: Random;
  /** Well under the node's lease, so a donor with nothing to do still reads as online. */
  claimEveryMs?: number;
  beatEveryMs?: number;
  retry?: RetryPolicy;
  /** How many finished results are kept to answer a job offered again. */
  keepResults?: number;
  /** How long a finished result is kept for a node that ended its lease and may hand it back. */
  keepHeldMs?: number;
}

export const DEFAULT_CLAIM_EVERY_MS = 15_000;
export const DEFAULT_BEAT_EVERY_MS = 20_000;
const DEFAULT_KEEP_RESULTS = 1000;
const DEFAULT_KEEP_HELD_MS = 3_600_000;
/** What a heartbeat shows of the output: the last lines, not the whole log. */
const TAIL_CHARS = 2_000;
/** A message cut to this keeps a result under the payload limit whatever its characters. */
const SHORT_MESSAGE_CHARS = 16_000;
/** Claims in a row after one that got a job, beyond the slots: refusals and replays take no slot. */
const EXTRA_CLAIMS = 8;

/** A signed result with the bytes of its files, kept until the node has it and after. */
interface KeptResult {
  envelope: Envelope;
  /** SHA-256 of the payload: what a follow-up names as `prev_result`. */
  sha256: string;
  status: ResultStatus;
  seq: number;
  blobs: Map<string, Uint8Array>;
}

interface Lease {
  id: string;
  /** Last heartbeat counter sent on this lease. A new lease starts again from 1. */
  counter: number;
}

/**
 * One job this donor has the work of. `running`: the runner has it. `sending`: the result is
 * built and not yet accepted. `idle`: an agent job's result is accepted and the workspace is kept
 * for a follow-up.
 */
interface Work {
  job: Job;
  workspace: Workspace;
  /** The lease the donor reports on; null after the node ended it while the work went on. */
  lease: Lease | null;
  /** The last lease it had: a late result is still worth trying there. */
  lastLeaseId: string;
  seq: number;
  phase: 'waiting' | 'running' | 'sending' | 'idle';
  sinceMs: number;
  outputAtMs: number | null;
  tail: string;
  handle: RunHandle | null;
  stopFor: 'wall' | 'cancel' | null;
  result: KeptResult | null;
  delivering: boolean;
  beating: boolean;
  /** Deliveries handled, by hash; acknowledged while the node still repeats them. */
  handled: Set<string>;
  acks: Set<string>;
  /** A verified cancel: the work is dropped once the node has the acknowledgement. */
  cancelled: boolean;
  /** One timer per purpose; setting one again replaces it. */
  timers: Map<'held' | 'idle' | 'wake', () => void>;
}

export class Donor {
  private readonly link: NodeLink;
  private readonly runner: Runner;
  private readonly workspaces: Workspaces;
  private policy: Policy;
  private readonly newPolicy: () => Policy | null;
  private readonly onEvent: (event: DonorEvent) => void;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly key: KeyPair;
  private readonly claimEveryMs: number;
  private readonly beatEveryMs: number;
  private readonly retry: RetryPolicy;
  private readonly keepResults: number;
  private readonly keepHeldMs: number;

  private readonly works = new Map<string, Work>();
  /** Every job_id this donor has started or refused, with its latest result while it is kept. */
  private readonly ledger = new Map<string, KeptResult | null>();
  /** SHA-256 of each verified job's payload, by job_id. */
  private readonly jobShas = new Map<string, string>();
  private claimId: string | null = null;
  private claiming = false;
  /** The cancel of each loop's next tick: one per loop, whatever the number of ticks. */
  private readonly loops = new Map<'claim' | 'beat', () => void>();
  /** Leases a refusal or an old result is being sent on, outside any work. */
  private readonly aside = new Set<string>();
  private readonly pauses = new AdapterPauses();
  private running = false;

  constructor(options: DonorOptions) {
    this.link = options.link;
    this.runner = options.runner;
    this.workspaces = options.workspaces;
    this.policy = options.policy;
    this.newPolicy = options.newPolicy ?? (() => null);
    this.onEvent = options.onEvent ?? (() => undefined);
    this.clock = options.clock;
    this.random = options.random;
    this.key = options.key;
    this.claimEveryMs = options.claimEveryMs ?? DEFAULT_CLAIM_EVERY_MS;
    this.beatEveryMs = options.beatEveryMs ?? DEFAULT_BEAT_EVERY_MS;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.keepResults = options.keepResults ?? DEFAULT_KEEP_RESULTS;
    this.keepHeldMs = options.keepHeldMs ?? DEFAULT_KEEP_HELD_MS;
  }

  /** Starts claiming at once, then on a steady period; heartbeats on their own period. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.every('claim', this.claimEveryMs, () => void this.claimOnce(), true);
    this.every('beat', this.beatEveryMs, () => this.beatAll(), false);
  }

  /** Stops the loop's own timers. Work in progress is left as it is. */
  stop(): void {
    this.running = false;
    for (const cancel of this.loops.values()) cancel();
    this.loops.clear();
  }

  /** Agent CLIs left out of the offer for now, and why. */
  paused(): Pause[] {
    return this.pauses.active(this.clock.nowMs());
  }

  /** Jobs the donor has the work of, and how far each is: for tests and for the owner. */
  holdings(): Array<{ job_id: string; phase: Work['phase']; lease_id: string | null }> {
    return [...this.works.values()].map((work) => ({
      job_id: work.job.job_id,
      phase: work.phase,
      lease_id: work.lease?.id ?? null,
    }));
  }

  snapshot(): DonorSnapshot {
    return {
      policy: this.policy,
      free_slots: Math.max(0, this.freeSlots()),
      paused: this.paused(),
      jobs: [...this.works.values()].map((work) => ({
        job_id: work.job.job_id,
        project: work.job.project,
        kind: work.job.run.kind,
        phase: work.phase,
        seq: work.seq,
        since_ms: work.sinceMs,
        output_at_ms: work.outputAtMs,
        tail: work.tail,
      })),
    };
  }

  private setPhase(work: Work, phase: Work['phase']): void {
    work.phase = phase;
    work.sinceMs = this.clock.nowMs();
  }

  private about(job: Job): { at_ms: number; job_id: string; project: KeyId } {
    return { at_ms: this.clock.nowMs(), job_id: job.job_id, project: job.project };
  }

  private every(name: 'claim' | 'beat', ms: number, fn: () => void, now: boolean): void {
    const tick = () => {
      if (!this.running) return;
      this.loops.set(name, this.clock.after(ms, tick));
      fn();
    };
    if (now) tick();
    else this.loops.set(name, this.clock.after(ms, tick));
  }

  // ---- claim -----------------------------------------------------------------------------------

  /**
   * One claim, retried with the same claim_id until the node answers: a claim whose reply was
   * lost may have handed out a lease, and only the same claim_id gets it back. A claim that got a
   * job is followed by another at once while slots are free, so a donor fills up in one go.
   */
  private async claimOnce(): Promise<void> {
    this.reloadPolicy();
    if (this.claiming) return;
    this.claiming = true;
    try {
      for (let round = 0; round < this.policy.slots + EXTRA_CLAIMS && this.running; round += 1) {
        this.claimId ??= toHex(this.random.bytes(16));
        const claimId = this.claimId;
        const reply = await this.withRetry(() => this.link.claim(claimId, this.offer()));
        this.claimId = null;
        this.forget(reply.gone);
        if (reply.lease === null) return;
        this.take(reply.lease);
        if (this.freeSlots() < 1) return;
      }
    } catch {
      // No answer after the retries: the next period tries again with the same claim_id.
    } finally {
      this.claiming = false;
    }
  }

  /**
   * The next offer and every job from here on go by the new policy; a run keeps the one it started
   * with. Work not begun, and workspaces kept only for a follow-up, go when the new policy no
   * longer allows their job. A follow-up that comes for one is carried on elsewhere by its bridge,
   * as for any donor that is gone; a `refused` answer would send the job's first turn round again.
   */
  private reloadPolicy(): void {
    const next = this.newPolicy();
    if (next === null) return;
    this.policy = next;
    for (const work of [...this.works.values()]) {
      if (work.phase !== 'idle' && work.phase !== 'waiting') continue;
      const reason = misfitReason(work.job, next);
      if (reason === null) continue;
      if (work.phase === 'waiting' && work.lease !== null) {
        this.sendAside(work.lease.id, work.job.project, this.keep(work.job, this.refusal(work.job, 'refused', reason)));
      }
      this.drop(work);
    }
  }

  private offer() {
    const holding = [...this.works.values()].filter((work) => work.lease === null).map((work) => work.job.job_id);
    return offerFrom(this.policy, this.freeSlots(), holding, this.paused());
  }

  /**
   * Work that runs takes a slot, and so does a result being sent on a live lease. An idle
   * workspace does not, nor a result only held for a node that may hand its job back.
   */
  private freeSlots(): number {
    const busy = [...this.works.values()].filter(
      (work) => work.phase === 'running' || work.phase === 'waiting' || (work.phase === 'sending' && work.lease !== null),
    ).length;
    return this.policy.slots - busy;
  }

  /** Held jobs the node says will never come back: their work is stopped and dropped, unsent. */
  private forget(gone: string[]): void {
    for (const jobId of gone) {
      const work = this.works.get(jobId);
      if (work !== undefined && work.lease === null) this.drop(work);
    }
  }

  /**
   * What to do with a job the node handed out. Never a second run: a job this donor has, or has
   * had, is answered from what it already holds.
   */
  private take(answer: ClaimAnswer): void {
    let job: Job;
    try {
      const opened = openAs('job', answer.job);
      job = opened.payload;
      assertNotExpired(job.expires_at_ms, this.clock.nowMs());
      const known = this.jobShas.get(job.job_id);
      // The same job_id with other bytes is not the job this donor ran: answer nothing.
      if (known !== undefined && known !== opened.sha256) return;
      this.jobShas.set(job.job_id, opened.sha256);
    } catch {
      // A job that does not verify is never run, and there is nobody to answer: its lease runs out.
      return;
    }
    const lease: Lease = { id: answer.lease_id, counter: 0 };

    const work = this.works.get(job.job_id);
    if (work !== undefined) {
      // Delivered and kept for a follow-up: its own lease is the good one. The new one gets the
      // stored result, as any job offered again after its result does.
      if (work.phase === 'idle' && work.result !== null) {
        this.sendAside(lease.id, job.project, work.result);
        return;
      }
      work.lease = lease;
      work.lastLeaseId = lease.id;
      if (work.phase === 'sending' && !work.delivering) void this.deliver(work);
      return;
    }
    if (this.ledger.has(job.job_id)) {
      const kept = this.ledger.get(job.job_id) ?? this.keep(job, this.refusal(job, 'failed', 'donor_error'));
      this.sendAside(lease.id, job.project, kept);
      return;
    }
    const reason = misfitReason(job, this.policy);
    if (reason !== null) {
      this.onEvent({ ...this.about(job), kind: 'refused', reason });
      this.sendAside(lease.id, job.project, this.keep(job, this.refusal(job, 'refused', reason)));
      return;
    }
    // Handed out just before this donor paused the CLI the job needs.
    const pause = this.pauseFor(job);
    if (pause?.why === 'not_logged_in') {
      // Only a person can log it in again: the job goes to another donor, never back here.
      const said = `${pause.adapter} is not logged in on this donor`;
      this.sendAside(lease.id, job.project, this.keep(job, this.refusal(job, 'refused', 'policy_adapter', said)));
      return;
    }
    this.begin(job, lease, pause?.until_ms ?? null);
  }

  /** The pause of the CLI the job would run on, when every CLI it accepts here is paused. */
  private pauseFor(job: Job): Pause | null {
    if (job.run.kind !== 'agent') return null;
    const paused = this.paused();
    const usable = job.run.adapters.filter((name) => this.policy.adapters.includes(name));
    const pauses = usable.map((name) => paused.find((pause) => pause.adapter === name));
    if (pauses.length === 0 || pauses.some((pause) => pause === undefined)) return null;
    // Waiting is worth it only for one that ends by itself; the soonest of those.
    const ending = pauses.filter((pause): pause is Pause => pause?.until_ms !== null && pause !== undefined);
    if (ending.length === 0) return pauses[0]!;
    return ending.reduce((soonest, pause) => (pause.until_ms! < soonest.until_ms! ? pause : soonest));
  }

  /**
   * A result for a lease no work of this donor stands on (a refusal, an old result). Sent in the
   * background: a node that keeps refusing it must not stop the claims.
   */
  private sendAside(leaseId: string, project: KeyId, kept: KeptResult): void {
    if (this.aside.has(leaseId)) return;
    this.aside.add(leaseId);
    void this.send(leaseId, project, kept)
      .catch(() => undefined)
      .finally(() => this.aside.delete(leaseId));
  }

  // ---- run -------------------------------------------------------------------------------------

  /**
   * `waitUntil`: the job's CLI is rate limited until then. The lease is held and beaten in phase
   * `starting`, saying why, and the run starts when the pause ends; nothing is in the ledger yet,
   * so a lease lost meanwhile drops the work and the job may come back here or go elsewhere.
   */
  private begin(job: Job, lease: Lease, waitUntil: number | null = null): void {
    let workspace: Workspace;
    try {
      workspace = this.workspaces.create(job.job_id);
    } catch (thrown) {
      // Never run, and never to be run here: the job_id stays in the ledger with this answer.
      this.ledger.set(job.job_id, null);
      const kept = this.keep(job, this.refusal(job, 'failed', 'donor_error', messageOf(thrown)));
      this.sendAside(lease.id, job.project, kept);
      return;
    }
    const work: Work = {
      job,
      workspace,
      lease,
      lastLeaseId: lease.id,
      seq: 0,
      phase: waitUntil === null ? 'running' : 'waiting',
      sinceMs: this.clock.nowMs(),
      outputAtMs: null,
      tail: '',
      handle: null,
      stopFor: null,
      result: null,
      delivering: false,
      beating: false,
      handled: new Set(),
      acks: new Set(),
      cancelled: false,
      timers: new Map(),
    };
    this.works.set(job.job_id, work);
    if (waitUntil !== null) {
      this.waitThenRun(work, waitUntil);
      return;
    }
    // Recorded before the run starts, so a job offered again while it runs is never run again.
    this.ledger.set(job.job_id, null);
    this.runOnce(work);
  }

  private waitThenRun(work: Work, until: number): void {
    const pause = this.pauseFor(work.job);
    work.tail = `nectary: waiting for ${pause?.adapter ?? 'the agent CLI'}: rate limited by its provider for another ${Math.ceil((until - this.clock.nowMs()) / 1000)}s\n`;
    work.timers.set(
      'wake',
      this.clock.after(Math.max(0, until - this.clock.nowMs()), () => {
        work.timers.delete('wake');
        if (this.works.get(work.job.job_id) !== work || work.cancelled) return;
        // Another limit since may have pushed the pause further.
        const still = this.pauseFor(work.job);
        if (still !== null && still.until_ms !== null && still.until_ms > this.clock.nowMs()) return this.waitThenRun(work, still.until_ms);
        this.ledger.set(work.job.job_id, null);
        this.runOnce(work);
      }),
    );
  }

  private runOnce(work: Work, followup?: Followup): void {
    const startedAt = this.clock.nowMs();
    this.setPhase(work, 'running');
    work.tail = '';
    work.outputAtMs = null;
    work.stopFor = null;
    this.onEvent({ ...this.about(work.job), kind: 'started', seq: work.seq });
    let handle: RunHandle;
    try {
      handle = this.runner.run(this.runnable(work.job, followup !== undefined), work.workspace, (chunk) => {
        work.tail = (work.tail + chunk).slice(-TAIL_CHARS);
        work.outputAtMs = this.clock.nowMs();
      }, followup);
    } catch (thrown) {
      work.handle = null;
      this.finish(work, { kind: 'crashed', error: messageOf(thrown) }, startedAt);
      return;
    }
    work.handle = handle;
    const wall = this.clock.after(work.job.needs.max_wall_s * 1000, () => {
      work.stopFor ??= 'wall';
      handle.stop();
    });
    const ended = (outcome: RunOutcome) => {
      wall();
      work.handle = null;
      this.finish(work, outcome, startedAt);
    };
    handle.outcome.then(ended, (thrown: unknown) => ended({ kind: 'crashed', error: messageOf(thrown) }));
  }

  /**
   * The job as the runner gets it: with only the agent CLIs the policy lists, and of those the ones
   * not paused, so a job that accepts two never runs on the one that is out. A follow-up goes back
   * to the CLI that has its session, paused or not.
   */
  private runnable(job: Job, followup: boolean): Job {
    if (job.run.kind !== 'agent') return job;
    const listed = job.run.adapters.filter((name) => this.policy.adapters.includes(name));
    const out = new Set(followup ? [] : this.paused().map((pause) => pause.adapter));
    const ready = listed.filter((name) => !out.has(name));
    return { ...job, run: { ...job.run, adapters: ready.length > 0 ? ready : listed } };
  }

  /**
   * Every run ends in a result. Whatever throws while it is built becomes `failed` /
   * `donor_error`; never a run left `running` with its slot taken for good.
   */
  private finish(work: Work, outcome: RunOutcome, startedAt: number): void {
    try {
      this.finished(work, outcome, startedAt);
    } catch (thrown) {
      if (this.works.get(work.job.job_id) !== work || work.stopFor === 'cancel') return;
      try {
        const now = this.clock.nowMs();
        const draft: ResultDraft = {
          ...this.draft(work.job, work.seq, startedAt),
          status: 'failed',
          reason: 'donor_error',
          message: messageOf(thrown).slice(-SHORT_MESSAGE_CHARS),
          finished_at_ms: now,
        };
        work.result = this.keep(work.job, seal('result', draft, this.key));
        this.built(work, draft, startedAt);
        void this.deliver(work);
      } catch {
        // Not even a bare failure could be signed: nothing can be sent, so nothing is held.
        this.drop(work);
      }
    }
  }

  private finished(work: Work, outcome: RunOutcome, startedAt: number): void {
    if (work.stopFor === 'cancel' || this.works.get(work.job.job_id) !== work) return;
    const collectAt = this.clock.nowMs();
    const draft = this.resultOf(work, outcome, startedAt);
    this.notePause(work.job, draft);
    const { files, blobs } = this.collect(work);
    // The runner says how long the inputs took; the rest, up to collecting out/, is the work.
    const fetchMs = Math.min(Math.max(0, outcome.fetch_ms ?? 0), collectAt - startedAt);
    const timings = { fetch_ms: fetchMs, start_ms: 0, run_ms: collectAt - startedAt - fetchMs, collect_ms: this.clock.nowMs() - collectAt };
    let final: ResultDraft = { ...draft, timings, finished_at_ms: this.clock.nowMs() };
    // The limits hold whatever the status: a failed or stopped run ships out/ too, within them.
    const fits =
      files.length <= MAX_RESULT_FILES &&
      files.every((file) => isSafeRelativePath(file.name)) &&
      files.reduce((sum, file) => sum + file.size, 0) <= work.job.needs.max_out_bytes;
    final = fits ? { ...final, files, refs: refsIn(blobs, files) } : withoutFiles(final);
    if (final.status === 'done' && work.job.run.kind === 'agent' && files.length === 0 && final.message === '') {
      final = { ...final, status: 'failed', reason: 'agent_no_output' };
    }
    const { envelope, withFiles } = this.sign(final);
    work.result = this.keep(work.job, envelope, withFiles ? blobs : new Map());
    this.built(work, openAs('result', envelope).payload, startedAt);
    void this.deliver(work);
  }

  private built(work: Work, result: Pick<ResultDraft, 'status' | 'reason'>, startedAt: number): void {
    this.setPhase(work, 'sending');
    const ran_ms = this.clock.nowMs() - startedAt;
    const reason = result.reason === undefined ? {} : { reason: result.reason };
    this.onEvent({ ...this.about(work.job), kind: 'ended', seq: work.seq, status: result.status, ...reason, ran_ms });
  }

  /** A provider that refused the run takes its adapter out of the offer; one that served it resets the backoff. */
  private notePause(job: Job, draft: ResultDraft): void {
    if (job.run.kind !== 'agent') return;
    const adapter = draft.claimed?.adapter ?? job.run.adapters.find((name) => this.policy.adapters.includes(name));
    if (adapter === undefined) return;
    if (draft.status === 'done') this.pauses.reached(adapter);
    else this.pauses.note(adapter, draft.reason, this.clock.nowMs());
  }

  /** The status and message the outcome stands for, before files are collected. */
  private resultOf(work: Work, outcome: RunOutcome, startedAt: number): ResultDraft {
    const base = { ...this.draft(work.job, work.seq, startedAt), ...(outcome.sandbox === undefined ? {} : { sandbox: outcome.sandbox }) };
    const agent = work.job.run.kind === 'agent';
    const claimed = outcome.kind !== 'stopped' && outcome.claimed !== undefined ? { claimed: outcome.claimed } : {};
    switch (outcome.kind) {
      case 'stopped':
        return { ...base, status: 'timeout', reason: 'wall_time', message: text(work.tail) };
      case 'crashed':
        return {
          ...base,
          ...claimed,
          status: 'failed',
          reason: outcome.reason ?? (agent ? 'agent_crashed' : 'donor_error'),
          message: text(outcome.error),
        };
      case 'exited':
        if (outcome.code === 0) return { ...base, ...claimed, status: 'done', message: text(outcome.message), exit_code: 0 };
        return {
          ...base,
          ...claimed,
          status: 'failed',
          reason: agent ? 'agent_crashed' : 'command_exit_nonzero',
          message: text(outcome.message),
          exit_code: outcome.code,
        };
    }
  }

  private collect(work: Work): { files: Array<{ name: string; size: number; sha256: string }>; blobs: Map<string, Uint8Array> } {
    const blobs = new Map<string, Uint8Array>();
    const files = work.workspace.listOut().flatMap((name) => {
      const bytes = work.workspace.readOut(name);
      if (bytes === null) return [];
      const sha256 = sha256Hex(bytes);
      blobs.set(sha256, bytes);
      return [{ name, size: bytes.length, sha256 }];
    });
    return { files, blobs };
  }

  // ---- deliver ---------------------------------------------------------------------------------

  /**
   * Sends the work's result until the node takes it, on whatever lease the work has by then: the
   * live one, else the last one, where the node takes it as late if nobody else has the job.
   */
  private async deliver(work: Work): Promise<void> {
    const kept = work.result;
    if (kept === null || work.delivering) return;
    work.delivering = true;
    try {
      for (;;) {
        const leaseId = work.lease?.id ?? work.lastLeaseId;
        const outcome = await this.send(leaseId, work.job.project, kept);
        if (this.works.get(work.job.job_id) !== work) return;
        if (outcome === 'accepted') return this.accepted(work);
        if (outcome === 'refused') return this.drop(work);
        // The lease is over. A newer one may have come meanwhile: try there. Else hold the result
        // for the node to hand the job back, for a while.
        if (work.lease !== null && work.lease.id !== leaseId) continue;
        if (work.lease?.id === leaseId) work.lease = null;
        this.setTimer(work, 'held', this.keepHeldMs, () => {
          if (work.lease === null && work.phase === 'sending') this.drop(work);
        });
        return;
      }
    } finally {
      work.delivering = false;
    }
  }

  private accepted(work: Work): void {
    const keepsWorkspace =
      work.result?.status === 'done' &&
      work.job.run.kind === 'agent' &&
      work.lease !== null &&
      !work.cancelled &&
      misfitReason(work.job, this.policy) === null;
    if (!keepsWorkspace) return this.drop(work);
    this.setPhase(work, 'idle');
    const seq = work.seq;
    this.setTimer(work, 'idle', this.policy.keep_idle_ms, () => {
      if (work.phase === 'idle' && work.seq === seq) this.drop(work);
    });
  }

  private setTimer(work: Work, name: 'held' | 'idle', ms: number, fn: () => void): void {
    work.timers.get(name)?.();
    work.timers.set(name, this.clock.after(ms, fn));
  }

  /**
   * One result to the node, retried while retrying can help, uploading what it says is missing.
   * Gives up only on an answer that will not change: the lease is over, or the node refuses it.
   */
  private async send(leaseId: string, project: KeyId, kept: KeptResult): Promise<'accepted' | 'expired' | 'refused'> {
    let lastMissing = '';
    let sameMissing = 0;
    for (;;) {
      try {
        await this.withRetry(() => this.link.result(leaseId, kept.envelope));
        return 'accepted';
      } catch (thrown) {
        if (thrown instanceof NoReply || asNectaryError(thrown).retryable) {
          // Past the retry cap: the result is kept, and tried again after the longest wait.
          await this.sleep(this.retry.maxMs);
          continue;
        }
        const error = asNectaryError(thrown);
        if (error.code === 'missing_blobs') {
          const missing = (error.details as { sha256?: unknown }).sha256;
          const hashes = Array.isArray(missing) ? missing.filter((hash): hash is string => typeof hash === 'string') : [];
          const absent = hashes.filter((hash) => !kept.blobs.has(hash));
          if (absent.length > 0) return 'refused';
          // Uploaded and still missing: the node is not keeping them. Wait before trying again.
          const key = [...hashes].sort().join(',');
          sameMissing = key === lastMissing ? sameMissing + 1 : 1;
          lastMissing = key;
          if (sameMissing >= 2) await this.sleep(this.retry.maxMs);
          try {
            for (const hash of hashes) await this.withRetry(() => this.link.putBlob(project, hash, kept.blobs.get(hash)!));
          } catch {
            await this.sleep(this.retry.maxMs);
          }
          continue;
        }
        return error.code === 'lease_expired' ? 'expired' : 'refused';
      }
    }
  }

  // ---- heartbeat -------------------------------------------------------------------------------

  private beatAll(): void {
    for (const work of this.works.values()) if (work.lease !== null && !work.beating) void this.beat(work, work.lease);
  }

  /** One beat, not retried: the next period sends a newer one, which is the retry. */
  private async beat(work: Work, lease: Lease): Promise<void> {
    const wasCancelled = work.cancelled;
    work.beating = true;
    lease.counter += 1;
    const acks = [...work.acks];
    try {
      const answer = await this.link.heartbeat(lease.id, { counter: lease.counter, progress: this.progress(work), acks });
      if (work.cancelled) return this.drop(work);
      const delivered = new Set<string>();
      for (const envelope of answer.deliveries) {
        const sha = this.onDelivery(work, envelope);
        if (sha !== null) delivered.add(sha);
      }
      // Only what the node still repeats needs acknowledging again.
      work.acks = new Set([...work.acks].filter((sha) => delivered.has(sha)));
    } catch (thrown) {
      if (thrown instanceof NoReply || asNectaryError(thrown).retryable) return;
      // The lease is over (or was never this donor's). Work still running goes on and is offered
      // to the node as held; a workspace kept only for a follow-up has nothing left to wait for.
      if (work.lease === lease) work.lease = null;
      if (work.phase === 'idle' || work.phase === 'waiting' || work.cancelled) this.drop(work);
    } finally {
      work.beating = false;
    }
    // A cancel just verified is acknowledged at once, not a period later: the work is already stopped.
    if (!wasCancelled && work.cancelled && this.works.get(work.job.job_id) === work && work.lease === lease) {
      await this.beat(work, lease);
    }
  }

  private progress(work: Work): Progress {
    switch (work.phase) {
      case 'waiting':
        return { phase: 'starting', tail: work.tail };
      case 'running':
        return { phase: 'running', tail: work.tail };
      case 'sending':
        return { phase: 'collecting', tail: work.tail };
      case 'idle':
        return { phase: 'idle' };
    }
  }

  /**
   * A follow-up or a cancel from the project, through the node. Acted on only once it verifies as
   * the project's own and names this job; then acknowledged. Returns its hash when handled.
   */
  private onDelivery(work: Work, envelope: Envelope): string | null {
    let opened;
    try {
      opened = open(envelope);
    } catch {
      return null;
    }
    if (opened.key !== work.job.project || !('job_id' in opened.payload) || opened.payload.job_id !== work.job.job_id) {
      return null;
    }
    const sha = opened.sha256;
    if (work.handled.has(sha)) {
      work.acks.add(sha);
      return sha;
    }
    if (opened.kind === 'cancel') {
      work.handled.add(sha);
      work.acks.add(sha);
      work.cancelled = true;
      this.onEvent({ ...this.about(work.job), kind: 'cancelled' });
      work.stopFor = 'cancel';
      work.handle?.stop();
      return sha;
    }
    if (opened.kind === 'followup') {
      const followup = opened.payload;
      if (work.phase !== 'idle' || followup.seq !== work.seq + 1) return null;
      // It must continue from the result this donor delivered, and still be wanted.
      if (work.result === null || followup.prev_result !== work.result.sha256) return null;
      try {
        assertNotExpired(followup.expires_at_ms, this.clock.nowMs());
      } catch {
        return null;
      }
      work.handled.add(sha);
      work.acks.add(sha);
      work.seq = followup.seq;
      work.result = null;
      this.runOnce(work, followup);
      return sha;
    }
    return null;
  }

  // ---- results and bookkeeping ------------------------------------------------------------------

  private draft(job: Job, seq: number, startedAt: number): ResultDraft {
    return {
      job_id: job.job_id,
      job_sha256: this.jobSha(job),
      seq,
      donor: this.key.id,
      status: 'done',
      started_at_ms: startedAt,
      finished_at_ms: this.clock.nowMs(),
    };
  }

  /** A result for work that never ran here: refused by policy, or a run whose result is gone. */
  private refusal(job: Job, status: 'refused' | 'failed', reason: Reason, message = ''): Envelope {
    const now = this.clock.nowMs();
    const draft: ResultDraft = { ...this.draft(job, 0, now), status, reason, finished_at_ms: now };
    return this.sign({ ...draft, message: message.slice(-SHORT_MESSAGE_CHARS) }).envelope;
  }

  /**
   * Signs the result, giving up what makes it unsignable one step at a time: refs the schema
   * refuses (from `out/result.json`), then a message too long for the payload, then the files.
   */
  private sign(draft: ResultDraft): { envelope: Envelope; withFiles: boolean } {
    const noRefs = { ...draft, refs: [] };
    const short = { ...noRefs, message: (draft.message ?? '').slice(-SHORT_MESSAGE_CHARS) };
    const tries: Array<[ResultDraft, boolean]> = [
      [draft, true],
      [noRefs, true],
      [short, true],
      [withoutFiles(short), false],
    ];
    let last: unknown;
    for (const [candidate, withFiles] of tries) {
      try {
        return { envelope: seal('result', candidate, this.key), withFiles };
      } catch (thrown) {
        last = thrown;
      }
    }
    throw last;
  }

  private keep(job: Job, envelope: Envelope, blobs = new Map<string, Uint8Array>()): KeptResult {
    const { payload, sha256 } = openAs('result', envelope);
    const kept: KeptResult = { envelope, sha256, status: payload.status, seq: payload.seq, blobs };
    this.ledger.delete(job.job_id);
    this.ledger.set(job.job_id, kept);
    // The oldest results are forgotten first; their job_ids stay, so they are never run again.
    const withResult = [...this.ledger.entries()].filter(([, value]) => value !== null);
    for (const [jobId] of withResult.slice(0, Math.max(0, withResult.length - this.keepResults))) {
      this.ledger.set(jobId, null);
    }
    return kept;
  }

  /** The SHA-256 of the job payload as it was signed, which is what a result must name. */
  private jobSha(job: Job): string {
    const sha = this.jobShas.get(job.job_id);
    if (sha === undefined) throw new NectaryError('internal', 'a result for a job never verified here');
    return sha;
  }

  private drop(work: Work): void {
    if (this.works.get(work.job.job_id) !== work) return;
    this.works.delete(work.job.job_id);
    for (const cancel of work.timers.values()) cancel();
    work.handle?.stop();
    this.workspaces.drop(work.job.job_id);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.clock.after(ms, resolve);
    });
  }

  /** The protocol's retry rule: back off with jitter while the failure is worth repeating. */
  private async withRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let retry = 1; ; retry += 1) {
      try {
        return await call();
      } catch (thrown) {
        const failure = thrown instanceof NoReply ? NO_REPLY : asNectaryError(thrown);
        const delay = retryDelayMs(retry, failure, this.random.float(), this.retry);
        if (delay === null) throw thrown;
        await this.sleep(delay);
      }
    }
  }
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}

/** Over a limit of out/: no files, and the reason says so. A run stopped by wall time keeps that reason. */
function withoutFiles(draft: ResultDraft): ResultDraft {
  const bare = { ...draft, files: [], refs: [] };
  if (draft.status === 'timeout') return { ...bare, message: `${draft.message ?? ''}\n(out/ was over the limits, so no files were sent)`.trim() };
  return { ...bare, status: 'failed', reason: 'out_too_large' };
}

function text(value: string): string {
  return value.slice(-MAX_TEXT_CHARS);
}

/** The refs a job declared in `out/result.json`, if that file holds `{"refs": [...]}`. */
function refsIn(blobs: Map<string, Uint8Array>, files: Array<{ name: string; sha256: string }>): Array<{ kind: string }> {
  const file = files.find((candidate) => candidate.name === 'result.json');
  const bytes = file === undefined ? undefined : blobs.get(file.sha256);
  if (bytes === undefined) return [];
  try {
    const parsed = JSON.parse(fromUtf8(bytes)) as { refs?: unknown };
    return Array.isArray(parsed.refs) ? (parsed.refs as Array<{ kind: string }>) : [];
  } catch {
    return [];
  }
}
