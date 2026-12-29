// The worker loop: claim work, check it, run it, keep the node informed, deliver the result.
//
// Two promises shape it. A job is never run twice: whatever the node offers again (after a lost
// lease, a restart, or a replay), the worker answers from the run it already has. Only a run its own
// restart cut short is begun again, and no more times than the queen signed for. And a worker that
// loses the node loses nothing: the work goes on, the result is kept, and both reach the node once
// it is back.

import { createHash } from 'node:crypto';
import {
  asNectaryError,
  NectaryError,
  assertNotExpired,
  CLOCK_SKEW_MS,
  DEFAULT_RETRY,
  MAX_TEXT_CHARS,
  NO_REPLY,
  open,
  retryDelayMs,
  sha256Hex,
  toBase64Url,
  fromUtf8,
  isSafeRelativePath,
  MAX_RESULT_FILES,
  toHex,
  type WorkerBox,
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
import { CLI_OUT_REASONS, joined, leavesFolder, piecesOf, type Body, type ClaimAnswer, type ClaimReply, type Progress } from '../node/index.ts';
import { MemoryLedger, type Ledger, type SeenJob, type StoredWork } from './ledger.ts';
import { NoReply, type NodeLink } from './link.ts';
import { AdapterPauses, pausedName, type Pause } from './pauses.ts';
import { adaptersFor, adaptersUp, misfitReason, modelsOf, offerFrom, pauseOn, providersOf, type Policy } from './policy.ts';
import type { OutFile, RunHandle, RunOutcome, Runner, Workspace } from './runner.ts';
import { resultInfo, sealOutFile, sealedTail, SealedInputs, signResult, takeFollowup, takeJob, type AnyReason, type AnyResultDraft, type Sealing } from './sealed.ts';

/** Where a job's workspace comes from, and where it goes when the worker is done with it. */
export interface Workspaces {
  create(jobId: string): Workspace;
  drop(jobId: string): void;
  /** The workspace an earlier run of the worker left for the job, or null when there is none. */
  reopen?(jobId: string): Workspace | null;
}

/** Something that happened to a job here, for whoever watches the worker. Told as it happens. */
export type WorkerEvent = { at_ms: number; job_id: string; queen: KeyId } & (
  | { kind: 'started'; seq: number }
  | { kind: 'ended'; seq: number; status: ResultStatus; reason?: AnyReason; ran_ms: number }
  | { kind: 'refused'; reason: AnyReason }
  | { kind: 'cancelled' }
  /** Its queen was taken out of the policy while it ran. */
  | { kind: 'withdrawn' }
  /** Carried over from before the worker last stopped. */
  | { kind: 'restored'; phase: StoredWork['phase'] }
);

/** What the worker has in hand now: for its owner, on its own machine. */
export interface WorkerSnapshot {
  policy: Policy;
  free_slots: number;
  paused: Pause[];
  jobs: Array<{
    job_id: string;
    queen: KeyId;
    kind: Job['run']['kind'];
    phase: Work['phase'];
    seq: number;
    /** When it entered its phase. */
    since_ms: number;
    /** When it last printed; null before it did. */
    output_at_ms: number | null;
    tail: string;
    /** Once its result is taken and its folder kept: how it ended, and until when the folder stays. */
    ended?: ResultStatus;
    kept_until_ms?: number;
  }>;
}

export interface WorkerOptions {
  key: KeyPair;
  /** Opens the jobs sealed for this worker: from the same seed as `key`. Without it every sealed job is refused. */
  box?: WorkerBox;
  /** Where the blobs of sealed inputs are noted: the same one the workspaces fetch through. */
  inputs?: SealedInputs;
  link: NodeLink;
  runner: Runner;
  workspaces: Workspaces;
  policy: Policy;
  /** What outlives a restart. Default: kept in memory, so nothing does. */
  ledger?: Ledger;
  /**
   * Whether a run cut when the worker last stopped is known to have ended, by where it ran. Default:
   * never known, so none is begun again.
   */
  earlierRunOver?: (sandbox: SeenJob['sandbox']) => boolean;
  /** Asked before each claim: the policy its owner changed it to since, or null. */
  newPolicy?: () => Policy | null;
  onEvent?: (event: WorkerEvent) => void;
  /** Told of what went wrong here and was got over, for the worker's log. */
  onProblem?: (text: string) => void;
  clock: Clock;
  random: Random;
  /**
   * How often to ask a node that does not hold claims, or any node with no slot free, and to look at what
   * changed here. Well under the node's lease, so a worker with nothing to do still reads as online.
   */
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
/** The first word of work that began does not wait for the period: until it comes, whoever sent the job is told that it has not. */
export const FIRST_BEAT_MS = 2_000;
/**
 * How long the node is asked to hold a claim it has nothing for. Under half its lease, so the worker
 * still reads as online if one is lost, and under what proxies and routers let a line be silent for.
 */
export const CLAIM_WAIT_MS = 25_000;
const DEFAULT_KEEP_RESULTS = 1000;
const DEFAULT_KEEP_HELD_MS = 3_600_000;
/** What a heartbeat shows of the output: the last lines, not the whole log. */
const TAIL_CHARS = 2_000;
/** A message cut to this keeps a result under the payload limit whatever its characters. */
const SHORT_MESSAGE_CHARS = 16_000;
/** Claims in a row after one that got a job, beyond the slots: refusals and replays take no slot. */
const EXTRA_CLAIMS = 8;

/** A signed result. Its files are in the ledger until the node has it. */
interface KeptResult {
  job_id: string;
  envelope: Envelope;
  /** SHA-256 of the payload: what a follow-up names as `prev_result`. */
  sha256: string;
  status: ResultStatus;
  reason: AnyReason | undefined;
  seq: number;
  /** The work itself began: see `leavesFolder`. */
  ran: boolean;
  hasFiles: boolean;
  /** Files the ledger could not take (a full disk): held here instead, until the node has them. */
  unsaved: Map<string, Uint8Array>;
}

interface Lease {
  id: string;
  /** Last heartbeat counter sent on this lease. A new lease starts again from 1. */
  counter: number;
}

/**
 * One job this worker has the work of. `running`: the runner has it. `sending`: the result is
 * built and not yet accepted. `idle`: an agent job's result is accepted, done or failed, and the
 * workspace is kept for a follow-up.
 */
interface Work {
  job: Job;
  /** The job as it was signed: what the ledger keeps. */
  envelope: Envelope;
  /** Null only for a result carried over a restart whose folder is gone: it can still be sent. */
  workspace: Workspace | null;
  /** The lease the worker reports on; null after the node ended it while the work went on. */
  lease: Lease | null;
  /** The last lease it had: a late result is still worth trying there. */
  lastLeaseId: string;
  seq: number;
  phase: 'waiting' | 'running' | 'sending' | 'idle';
  sinceMs: number;
  outputAtMs: number | null;
  tail: string;
  handle: RunHandle | null;
  stopFor: 'wall' | 'cancel' | 'withdrawn' | null;
  result: KeptResult | null;
  delivering: boolean;
  /** The result whose last output the node was told of. */
  saidEndOf: KeptResult | null;
  beating: boolean;
  /** Deliveries handled, by hash; acknowledged while the node still repeats them. */
  handled: Set<string>;
  acks: Set<string>;
  /** A verified cancel: the work is dropped once the node has the acknowledgement. */
  cancelled: boolean;
  /** `waiting` for a slot, not for a paused CLI. */
  needsSlot: boolean;
  /** One timer per purpose; setting one again replaces it. */
  timers: Map<'held' | 'idle' | 'wake', () => void>;
}

export class Worker {
  private readonly link: NodeLink;
  private readonly runner: Runner;
  private readonly workspaces: Workspaces;
  private readonly ledger: Ledger;
  private readonly earlierRunOver: (sandbox: SeenJob['sandbox']) => boolean;
  private policy: Policy;
  private readonly newPolicy: () => Policy | null;
  private readonly onEvent: (event: WorkerEvent) => void;
  private readonly onProblem: (text: string) => void;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly key: KeyPair;
  private readonly box: WorkerBox | null;
  private readonly inputs: SealedInputs;
  private readonly claimEveryMs: number;
  private readonly beatEveryMs: number;
  private readonly retry: RetryPolicy;
  private readonly keepResults: number;
  private readonly keepHeldMs: number;

  private readonly works = new Map<string, Work>();
  /** Every job_id this worker has started or refused, with its latest result while it is kept, until the job expires. */
  private readonly answers = new Map<string, KeptResult | null>();
  /** SHA-256 of each verified job's payload, by job_id. */
  private readonly jobShas = new Map<string, string>();
  /** What opens and seals each sealed job, by job_id. A job with none here is a clear one. */
  private readonly sealings = new Map<string, Sealing>();
  /** Until when each of those must be remembered: past it the job is refused as expired. */
  private readonly rememberUntil = new Map<string, number>();
  /** Jobs whose record of having begun is on the disk and cannot be read. */
  private readonly unread = new Set<string>();
  /** What the ledger says of each job begun here. */
  private readonly begun = new Map<string, SeenJob>();
  /** Jobs whose run was still going when the worker last stopped, not begun again since. */
  private readonly cut = new Set<string>();
  private restored = false;
  private claimId: string | null = null;
  private claiming = false;
  /** The claim the node may be holding: the offer it was made with, and how to hang up on it. */
  private held: { offer: string; cut: AbortController } | null = null;
  /** Whether the last claim was answered: one is held only then, so that a node out of reach shows at once. */
  private nodeAnswers = false;
  /** No slot was free when the worker last asked: it asks again as soon as one is. */
  private full = false;
  private reoffering = false;
  /** The cancel of each loop's next tick: one per loop, whatever the number of ticks. */
  private readonly loops = new Map<'claim' | 'beat', () => void>();
  /** Leases a refusal or an old result is being sent on, outside any work. */
  private readonly aside = new Set<string>();
  private readonly pauses = new AdapterPauses();
  private running = false;

  constructor(options: WorkerOptions) {
    this.link = options.link;
    this.runner = options.runner;
    this.workspaces = options.workspaces;
    this.ledger = options.ledger ?? new MemoryLedger();
    this.earlierRunOver = options.earlierRunOver ?? (() => false);
    this.policy = options.policy;
    this.newPolicy = options.newPolicy ?? (() => null);
    this.onEvent = options.onEvent ?? (() => undefined);
    this.onProblem = options.onProblem ?? (() => undefined);
    this.clock = options.clock;
    this.random = options.random;
    this.key = options.key;
    if (options.box !== undefined && options.box.id !== options.key.id) throw new Error('the box is of another key than the worker signs with');
    this.box = options.box ?? null;
    this.inputs = options.inputs ?? new SealedInputs();
    this.claimEveryMs = options.claimEveryMs ?? DEFAULT_CLAIM_EVERY_MS;
    this.beatEveryMs = options.beatEveryMs ?? DEFAULT_BEAT_EVERY_MS;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.keepResults = options.keepResults ?? DEFAULT_KEEP_RESULTS;
    this.keepHeldMs = options.keepHeldMs ?? DEFAULT_KEEP_HELD_MS;
  }

  /**
   * Starts claiming at once, then on a steady period; heartbeats on their own period. First it takes
   * up what the worker owed when it last stopped.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    if (!this.restored) {
      this.restored = true;
      this.restore();
    }
    this.every('claim', this.claimEveryMs, () => this.inBackground(this.claimOnce(), 'claiming'), true);
    this.every('beat', this.beatEveryMs, () => this.beatAll(), false);
  }

  /** Stops the loop's own timers. Work in progress is left as it is. */
  stop(): void {
    this.running = false;
    for (const cancel of this.loops.values()) cancel();
    this.loops.clear();
    this.held?.cut.abort();
  }

  /** Its owner changed the policy a moment ago: it goes by it from now on, and not from the next time it would look. */
  policyChanged(): void {
    if (this.running) this.inBackground(this.claimOnce(), 'claiming');
  }

  /** Agent CLIs, or some of their models, that take no job for now, and why. */
  paused(): Pause[] {
    return this.pauses.active(this.clock.nowMs());
  }

  /** Jobs the worker has the work of, and how far each is: for tests and for the owner. */
  holdings(): Array<{ job_id: string; phase: Work['phase']; lease_id: string | null }> {
    return [...this.works.values()].map((work) => ({
      job_id: work.job.job_id,
      phase: work.phase,
      lease_id: work.lease?.id ?? null,
    }));
  }

  snapshot(): WorkerSnapshot {
    return {
      policy: this.policy,
      free_slots: Math.max(0, this.freeSlots()),
      paused: this.paused(),
      jobs: [...this.works.values()].map((work) => ({
        job_id: work.job.job_id,
        queen: work.job.queen,
        kind: work.job.run.kind,
        phase: work.phase,
        seq: work.seq,
        since_ms: work.sinceMs,
        output_at_ms: work.outputAtMs,
        tail: work.tail,
        ...(work.phase !== 'idle' || work.result === null ? {} : { ended: work.result.status, kept_until_ms: work.sinceMs + this.policy.keep_idle_ms }),
      })),
    };
  }

  private setPhase(work: Work, phase: Work['phase']): void {
    work.phase = phase;
    work.sinceMs = this.clock.nowMs();
    this.reoffer();
    if (phase !== 'running') return;
    this.clock.after(FIRST_BEAT_MS, () => {
      const still = this.running && this.works.get(work.job.job_id) === work && work.phase === 'running';
      if (still && work.lease !== null && !work.beating) this.inBackground(this.beat(work, work.lease), `heartbeat of job ${work.job.job_id}`);
    });
  }

  private about(job: Job): { at_ms: number; job_id: string; queen: KeyId } {
    return { at_ms: this.clock.nowMs(), job_id: job.job_id, queen: job.queen };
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

  /** Work nobody waits for. A fault in one job's must not end the process and every other job with it. */
  private inBackground(work: Promise<void>, what: string): void {
    work.catch((thrown: unknown) => this.onProblem(`${what}: ${messageOf(thrown)}`));
  }

  // ---- after a restart -------------------------------------------------------------------------

  private restore(): void {
    for (const record of this.ledger.seen()) {
      const { job_id, sha256, until_ms } = record;
      if (record.unreadable === true) {
        // Begun here, and that is all the disk still says: answered as lost when it is handed back, never run.
        this.unread.add(job_id);
        this.answers.set(job_id, null);
        continue;
      }
      this.begun.set(job_id, record);
      if (record.over !== true && record.starts !== undefined) this.cut.add(job_id);
      this.jobShas.set(job_id, sha256);
      this.rememberUntil.set(job_id, until_ms);
      this.answers.set(job_id, null);
    }
    for (const stored of this.ledger.works()) {
      // It has a result, so its run ended, even if the worker stopped before noting it.
      this.runOver(stored.job_id);
      try {
        this.takeUp(stored);
      } catch (thrown) {
        this.onProblem(`job ${stored.job_id}, kept from before the worker stopped, cannot be taken up: ${messageOf(thrown)}`);
        this.inLedger(() => this.ledger.dropWork(stored.job_id));
      }
    }
    // At once: the lease has been silent since the worker stopped.
    this.beatAll();
  }

  private takeUp(stored: StoredWork): void {
    const taken = this.open(stored.job);
    const { job, sha256 } = taken;
    const result = resultInfo(stored.result);
    if (result.key !== this.key.id) throw new Error('its result is signed with another key');
    this.remember(job, sha256);
    const work = this.newWork(job, stored.job, this.workspaces.reopen?.(job.job_id) ?? null, stored.lease_id);
    // The node takes only a counter above the last one it saw, which nobody wrote down. The time is
    // above any count of beats, and above the time of an earlier restart.
    work.lease!.counter = this.clock.nowMs();
    work.seq = stored.seq;
    work.phase = stored.phase;
    work.sinceMs = stored.at_ms;
    work.handled = new Set(stored.handled);
    work.result = this.keep(job, stored.result);
    this.works.set(job.job_id, work);
    if (stored.phase === 'idle') {
      if (work.workspace === null || misfitReason(job, this.policy) !== null) return this.drop(work);
      this.dropWhenIdleFor(work, this.policy.keep_idle_ms - (this.clock.nowMs() - stored.at_ms));
    } else this.sendResult(work);
    this.onEvent({ ...this.about(job), kind: 'restored', phase: stored.phase });
  }

  /** What the ledger must hold of the work from now on. */
  private store(work: Work): void {
    const { job, phase, result } = work;
    if (result === null || (phase !== 'sending' && phase !== 'idle')) return;
    this.inLedger(() =>
      this.ledger.putWork({
        job_id: job.job_id,
        job: work.envelope,
        lease_id: work.lastLeaseId,
        seq: work.seq,
        phase,
        at_ms: work.sinceMs,
        result: result.envelope,
        handled: [...work.handled],
      }),
    );
  }

  /** A ledger that cannot be written costs what a restart would lose, not the work in hand. */
  private inLedger(write: () => void): boolean {
    try {
      write();
      return true;
    } catch (thrown) {
      this.onProblem(`the ledger could not be written; a restart now would lose work: ${messageOf(thrown)}`);
      return false;
    }
  }

  /** The job's run ended: a restart from here on never begins it again, unless it ended with its CLI out. */
  private runOver(jobId: string, cliOut = false): void {
    this.cut.delete(jobId);
    const record = this.begun.get(jobId);
    if (record === undefined || record.over === true) return;
    const over = { ...record, over: true, ...(cliOut ? { cli_out: true } : {}) };
    this.begun.set(jobId, over);
    this.inLedger(() => this.ledger.see(over));
  }

  /**
   * Null when a job the worker's own stop cut short may be begun again; else why not. Counted here,
   * never by the attempt the lease names: the node sets that one, and it could go on for ever.
   */
  private notAgain(job: Job): string | null {
    const lost = 'this worker began the job before and no longer has its result';
    const record = this.begun.get(job.job_id);
    if (!this.cut.has(job.job_id) || record?.starts === undefined || record.starts >= job.attempts) return lost;
    if (this.earlierRunOver(record.sandbox)) return null;
    return `${lost}; it was cut when the worker stopped, and what it started may still be running there, so it is not begun again`;
  }

  /** The job's last run here ended with its agent CLI out, and the node hands it back: that run did nothing to be kept from. */
  private mayTryAgain(job: Job): boolean {
    const record = this.begun.get(job.job_id);
    return record?.cli_out === true && record.over === true && (record.starts ?? 0) < job.attempts;
  }

  /** The job goes on here from a run that ended with its CLI out: from now on there is something to be kept from. */
  private goesOn(jobId: string): void {
    const record = this.begun.get(jobId);
    if (record?.cli_out !== true) return;
    const { cli_out: _, ...rest } = record;
    this.begun.set(jobId, rest);
    this.inLedger(() => this.ledger.see(rest));
  }

  /** Checks a job envelope and opens it, keeping what its result will be sealed with. */
  private open(envelope: unknown): ReturnType<typeof takeJob> {
    const taken = takeJob(envelope, this.box, this.inputs);
    const known = this.jobShas.get(taken.job.job_id);
    // Kept from the first time on: the follow-up being answered is noted there. Never for other bytes.
    if ((known === undefined || known === taken.sha256) && !this.sealings.has(taken.job.job_id)) {
      this.sealings.set(taken.job.job_id, taken.sealing);
    }
    return taken;
  }

  private sealingOf(jobId: string): Sealing {
    const sealing = this.sealings.get(jobId);
    if (sealing === undefined) throw new NectaryError('internal', 'a job never opened here');
    return sealing;
  }

  private remember(job: Job, sha256: string): void {
    this.jobShas.set(job.job_id, sha256);
    this.rememberUntil.set(job.job_id, job.expires_at_ms + CLOCK_SKEW_MS);
  }

  private forgetExpired(): void {
    const now = this.clock.nowMs();
    for (const [jobId, until] of this.rememberUntil) {
      if (until >= now || this.works.has(jobId)) continue;
      this.rememberUntil.delete(jobId);
      this.jobShas.delete(jobId);
      this.sealings.delete(jobId);
      this.answers.delete(jobId);
      this.begun.delete(jobId);
      this.cut.delete(jobId);
      this.inLedger(() => this.ledger.forget(jobId));
    }
  }

  // ---- claim -----------------------------------------------------------------------------------

  /**
   * Claims for as long as it is worth it. One that got a job is followed by another at once while slots
   * are free, so a worker fills up in one go. So is one the node held until its time was up: an idle worker
   * always has a claim waiting there. A node that answers with nothing at once, as one of before does,
   * is asked again at the next period.
   */
  private async claimOnce(): Promise<void> {
    this.reloadPolicy();
    this.startWaiting();
    this.forgetExpired();
    if (this.claiming) return this.reoffer();
    this.claiming = true;
    try {
      for (let taken = 0; taken < this.policy.slots + EXTRA_CLAIMS; ) {
        const askedAt = this.clock.nowMs();
        const asked = await this.ask();
        if (asked === null) return;
        this.forget(asked.reply.gone);
        if (asked.reply.lease !== null) {
          // The claim may have waited for long: the job goes by the policy as it is now.
          this.reloadPolicy();
          this.take(asked.reply.lease);
          if (this.freeSlots() < 1) return;
          taken += 1;
          continue;
        }
        const changed = asked.again || asked.offer !== JSON.stringify(this.offer());
        const waited = this.clock.nowMs() - askedAt >= Math.min(this.claimEveryMs, CLAIM_WAIT_MS / 2);
        if (!changed && !waited) return;
        taken = 0;
      }
    } catch {
      // No answer after the retries: the next period tries again with the same claim_id.
    } finally {
      this.claiming = false;
      this.full = this.freeSlots() < 1;
    }
  }

  /**
   * One claim, retried with the same claim_id until the node answers: a claim whose reply was lost may
   * have handed out a lease, and only the same claim_id gets it back. That goes for one this worker hung
   * up on too, because what it offers changed. Null when the worker stopped. `again`: nothing for it, but
   * the node was not asked to hold it, or was no longer holding it when the last offer came.
   */
  private async ask(): Promise<{ reply: ClaimReply; offer: string; again: boolean } | null> {
    this.claimId ??= toHex(this.random.bytes(16));
    const claimId = this.claimId;
    let hungUp = false;
    const asked = await this.withRetry(async () => {
      while (this.running) {
        const offer = this.offer();
        const free = offer.free_slots > 0;
        const held = { offer: JSON.stringify(offer), cut: new AbortController() };
        // One with no free slot is answered at once: it only asks after the jobs it holds.
        const waitMs = free && this.nodeAnswers ? CLAIM_WAIT_MS : 0;
        if (waitMs > 0) this.held = held;
        try {
          const reply = await this.link.claim(claimId, offer, waitMs, held.cut.signal);
          const again = hungUp || (free && !this.nodeAnswers);
          this.nodeAnswers = true;
          return { reply, offer: held.offer, again };
        } catch (thrown) {
          if (!held.cut.signal.aborted) {
            this.nodeAnswers = false;
            throw thrown;
          }
          hungUp = true;
        } finally {
          this.held = null;
        }
      }
      return null;
    });
    if (asked !== null) this.claimId = null;
    return asked;
  }

  /**
   * The node matches jobs against the offer a claim was made with. When that has changed, the claim it
   * holds is hung up on and made again; a slot free again after none was is offered at once. Looked at
   * when what is going on now is done: a change may take several steps.
   */
  private reoffer(): void {
    if (this.reoffering) return;
    this.reoffering = true;
    queueMicrotask(() => {
      this.reoffering = false;
      if (!this.running) return;
      if (this.held !== null) {
        if (this.held.offer !== JSON.stringify(this.offer())) this.held.cut.abort();
      } else if (!this.claiming && this.full && this.freeSlots() > 0) this.inBackground(this.claimOnce(), 'claiming');
    });
  }

  /**
   * The next offer and every job from here on go by the new policy; a run keeps the one it started
   * with, unless its queen was taken out: that is trust taken back, so it is stopped at once and its
   * result says so. Work not begun, and workspaces kept only for a follow-up, go when the new policy no
   * longer allows their job. A follow-up that comes for one is carried on elsewhere by its bridge,
   * as for any worker that is gone; a `refused` answer would send the job's first turn round again.
   */
  private reloadPolicy(): void {
    const next = this.newPolicy();
    if (next === null) return;
    this.policy = next;
    for (const work of [...this.works.values()]) {
      const reason = misfitReason(work.job, next);
      if (work.phase === 'running' && reason === 'policy_queen') this.withdraw(work);
      if (work.phase !== 'idle' && work.phase !== 'waiting') continue;
      if (reason === null) continue;
      if (work.phase === 'waiting' && work.lease !== null) {
        this.sendAside(work.lease.id, work.job.queen, this.keep(work.job, this.refusal(work.job, 'refused', reason)));
      }
      this.drop(work);
    }
  }

  private withdraw(work: Work): void {
    if (work.stopFor === 'cancel' || work.stopFor === 'withdrawn') return;
    work.stopFor = 'withdrawn';
    this.onEvent({ ...this.about(work.job), kind: 'withdrawn' });
    try {
      work.handle?.stop();
    } catch (thrown) {
      this.onProblem(`stopping job ${work.job.job_id}: ${messageOf(thrown)}`);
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
   * What to do with a job the node handed out. A job this worker has, or has had, is answered from
   * what it already holds; only one its own restart cut short may run again.
   */
  private take(answer: ClaimAnswer): void {
    let job: Job;
    let unreadable: string | null;
    try {
      const opened = this.open(answer.job);
      ({ job, unreadable } = opened);
      assertNotExpired(job.expires_at_ms, this.clock.nowMs());
      const known = this.jobShas.get(job.job_id);
      // The same job_id with other bytes is not the job this worker ran: answer nothing.
      if (known !== undefined && known !== opened.sha256) return;
      this.remember(job, opened.sha256);
      if (this.unread.delete(job.job_id)) {
        // Written whole again, with no count of its starts: such a record is of a job never begun again,
        // and it is forgotten when the job expires, as any other.
        const again: SeenJob = { job_id: job.job_id, sha256: opened.sha256, until_ms: job.expires_at_ms + CLOCK_SKEW_MS };
        this.begun.set(job.job_id, again);
        this.inLedger(() => this.ledger.see(again));
      }
    } catch {
      // A job that does not verify is never run, and there is nobody to answer: its lease runs out.
      return;
    }
    const lease: Lease = { id: answer.lease_id, counter: 0 };

    const work = this.works.get(job.job_id);
    if (work !== undefined) {
      // Delivered and kept for a follow-up: its own lease is the good one. The new one gets the
      // stored result, as any job offered again after its result does.
      if (work.phase !== 'idle' || work.result === null) {
        work.lease = lease;
        work.lastLeaseId = lease.id;
        this.store(work);
        if (work.phase === 'sending' && !work.delivering) this.sendResult(work);
        return;
      }
      if (!this.mayTryAgain(job)) {
        this.sendAside(lease.id, job.queen, work.result);
        return;
      }
      // Given back with its CLI out, and here again before this worker heard that its lease was over: it starts anew.
      this.drop(work);
    }
    if (this.answers.has(job.job_id) && !this.mayTryAgain(job)) {
      const earlier = this.answers.get(job.job_id) ?? null;
      const why = earlier === null ? this.notAgain(job) : null;
      if (earlier !== null || why !== null) {
        this.sendAside(lease.id, job.queen, earlier ?? this.keep(job, this.refusal(job, 'failed', 'worker_error', why ?? '')));
        return;
      }
    }
    const reason = misfitReason(job, this.policy);
    if (reason !== null) {
      this.onEvent({ ...this.about(job), kind: 'refused', reason });
      this.sendAside(lease.id, job.queen, this.keep(job, this.refusal(job, 'refused', reason, reason === 'policy_adapter' ? this.lacks(job) : '')));
      return;
    }
    if (unreadable !== null) {
      // Sealed for other workers, or not what its clear part says: another worker may open it.
      this.onProblem(`job ${job.job_id} cannot be opened here: ${unreadable}`);
      this.onEvent({ ...this.about(job), kind: 'refused', reason: 'sealed_unreadable' });
      this.sendAside(lease.id, job.queen, this.keep(job, this.refusal(job, 'refused', 'sealed_unreadable')));
      return;
    }
    // Handed out just before this worker paused the CLI the job needs, or for a model of it that is out
    // while others are not: the node cannot tell which one the job asks for.
    const pause = this.pauseFor(job);
    if (pause !== null && this.mayGiveBack(job)) {
      this.giveBack(job, lease, pause);
      return;
    }
    if (pause?.why === 'not_logged_in') {
      // Only a person can log it in again: the job goes to another worker, never back here.
      const said = `${pausedName(pause)} is not logged in on this worker`;
      this.sendAside(lease.id, job.queen, this.keep(job, this.refusal(job, 'refused', 'policy_adapter', said)));
      return;
    }
    // The slots are the worker's to give, whatever the node hands out. An honest node can still be one
    // job over (a follow-up took the slot while the claim was on its way): that one waits, holding its
    // lease, since refusing it would bar this worker from it for good and silence would cost it an
    // attempt. Any more is not answered, and its lease runs out.
    if (this.freeSlots() < 0) {
      this.onProblem(`the node handed out job ${job.job_id} with no slot free: left alone`);
      return;
    }
    this.begin(job, answer.job, lease, pause?.until_ms ?? null);
  }

  /** Why no agent CLI here will do for the job, when it is for the model. */
  private lacks(job: Job): string {
    const { run } = job;
    if (run.kind !== 'agent' || run.model === undefined || !run.adapters.some((name) => this.policy.adapters.includes(name))) return '';
    return 'this worker does not have the model the job asks for';
  }

  /**
   * Whether a job whose model is out is better back in the queue, where another worker may take it, than
   * waiting here on its lease. Only while its CLI is on offer for other models, which is how it came. And
   * once: a node of before hands it back at once, and each time costs the job an attempt.
   */
  private mayGiveBack(job: Job): boolean {
    if (job.run.kind !== 'agent' || job.attempts < 2 || this.begun.get(job.job_id)?.cli_out === true) return false;
    const up = adaptersUp(this.policy, this.paused());
    return adaptersFor(job, this.policy).some((name) => up.includes(name));
  }

  /** The answer a run that met the same would give. The node hands the job here again only once the pause is over. */
  private giveBack(job: Job, lease: Lease, pause: Pause): void {
    const record: SeenJob = {
      job_id: job.job_id,
      sha256: this.jobSha(job),
      until_ms: job.expires_at_ms + CLOCK_SKEW_MS,
      starts: this.begun.get(job.job_id)?.starts ?? 0,
      over: true,
      cli_out: true,
    };
    this.begun.set(job.job_id, record);
    this.inLedger(() => this.ledger.see(record));
    const [reason, why] = pause.why === 'rate_limited' ? (['provider_rate_limited', 'is rate limited by its provider'] as const) : (['cli_not_logged_in', 'is not logged in'] as const);
    const said = `not started: ${pausedName(pause)} ${why} on this worker`;
    this.onEvent({ ...this.about(job), kind: 'refused', reason });
    this.sendAside(lease.id, job.queen, this.keep(job, this.refusal(job, 'failed', reason, said)));
  }

  /** The pause of what the job would run on, when every CLI it accepts here is paused for it. */
  private pauseFor(job: Job): Pause | null {
    if (job.run.kind !== 'agent') return null;
    const { model } = job.run;
    const paused = this.paused();
    const usable = adaptersFor(job, this.policy);
    const pauses = usable.map((name) => pauseOn(this.policy, name, model, paused));
    if (pauses.length === 0 || pauses.some((pause) => pause === undefined)) return null;
    // Waiting is worth it only for one that ends by itself; the soonest of those.
    const ending = pauses.filter((pause): pause is Pause => pause?.until_ms !== null && pause !== undefined);
    if (ending.length === 0) return pauses[0]!;
    return ending.reduce((soonest, pause) => (pause.until_ms! < soonest.until_ms! ? pause : soonest));
  }

  /**
   * A result for a lease no work of this worker stands on (a refusal, an old result). Sent in the
   * background: a node that keeps refusing it must not stop the claims.
   */
  private sendAside(leaseId: string, queen: KeyId, kept: KeptResult): void {
    if (this.aside.has(leaseId)) return;
    this.aside.add(leaseId);
    void this.send(leaseId, queen, kept)
      .catch(() => undefined)
      .finally(() => this.aside.delete(leaseId));
  }

  // ---- run -------------------------------------------------------------------------------------

  /**
   * `waitUntil`: the job's CLI is rate limited until then. The lease is held and beaten in phase
   * `starting`, saying why, and the run starts when the pause ends, as it does for a job that waits
   * for a slot; it does not count as run yet,
   * so a lease lost meanwhile drops the work and the job may come back here or go elsewhere.
   */
  private begin(job: Job, envelope: Envelope, lease: Lease, waitUntil: number | null = null): void {
    let workspace: Workspace;
    try {
      workspace = this.workspaces.create(job.job_id);
    } catch (thrown) {
      // Never run, and never to be run here: the job_id stays with this answer.
      this.answers.set(job.job_id, null);
      const kept = this.keep(job, this.refusal(job, 'failed', 'worker_error', messageOf(thrown)));
      this.sendAside(lease.id, job.queen, kept);
      return;
    }
    const work = this.newWork(job, envelope, workspace, lease.id);
    this.works.set(job.job_id, work);
    if (waitUntil !== null) this.waitThenRun(work, waitUntil);
    else this.runOnceFree(work);
  }

  private newWork(job: Job, envelope: Envelope, workspace: Workspace | null, leaseId: string): Work {
    return {
      job,
      envelope,
      workspace,
      lease: { id: leaseId, counter: 0 },
      lastLeaseId: leaseId,
      seq: 0,
      phase: 'waiting',
      sinceMs: this.clock.nowMs(),
      outputAtMs: null,
      tail: '',
      handle: null,
      stopFor: null,
      result: null,
      delivering: false,
      saidEndOf: null,
      beating: false,
      handled: new Set(),
      acks: new Set(),
      cancelled: false,
      needsSlot: false,
      timers: new Map(),
    };
  }

  /** The job's first run, now or once the worker has a slot for it. The work itself counts as taking one. */
  private runOnceFree(work: Work): void {
    work.needsSlot = this.freeSlots() < 0;
    if (work.needsSlot) {
      work.tail = 'nectary: waiting for a free slot on this worker\n';
      return;
    }
    // Recorded before the run starts, so a job offered again while it runs is never run again.
    const { job } = work;
    this.answers.set(job.job_id, null);
    const earlier = this.begun.get(job.job_id)?.starts ?? 0;
    const sandbox = this.runner.sandboxFor?.(this.runnable(job, false));
    const record: SeenJob = {
      job_id: job.job_id,
      sha256: this.jobSha(job),
      until_ms: job.expires_at_ms + CLOCK_SKEW_MS,
      starts: earlier + 1,
      ...(sandbox === undefined ? {} : { sandbox }),
    };
    const noted = this.inLedger(() => this.ledger.see(record));
    if (!noted && earlier > 0) {
      // Not counted, it could be begun again at every restart, past what the queen signed for.
      const said = 'this worker began the job before, and could not note on its disk that it begins it again';
      const { lease } = work;
      this.drop(work);
      if (lease !== null) this.sendAside(lease.id, job.queen, this.keep(job, this.refusal(job, 'failed', 'worker_error', said)));
      return;
    }
    this.begun.set(job.job_id, record);
    this.cut.delete(job.job_id);
    this.runOnce(work);
  }

  /** Runs the work that was only waiting for a slot, if there is one now. */
  private startWaiting(): void {
    for (const work of [...this.works.values()]) {
      if (!work.needsSlot || work.cancelled || this.freeSlots() < 0) continue;
      const until = this.pauseFor(work.job)?.until_ms ?? null;
      work.needsSlot = false;
      if (until !== null) this.waitThenRun(work, until);
      else this.runOnceFree(work);
    }
  }

  private waitThenRun(work: Work, until: number): void {
    const pause = this.pauseFor(work.job);
    work.tail = `nectary: waiting for ${pause === null ? 'the agent CLI' : pausedName(pause)}: rate limited by its provider for another ${Math.ceil((until - this.clock.nowMs()) / 1000)}s\n`;
    work.timers.set(
      'wake',
      this.clock.after(Math.max(0, until - this.clock.nowMs()), () => {
        work.timers.delete('wake');
        if (this.works.get(work.job.job_id) !== work || work.cancelled) return;
        // Another limit since may have pushed the pause further.
        const still = this.pauseFor(work.job);
        if (still !== null && still.until_ms !== null && still.until_ms > this.clock.nowMs()) return this.waitThenRun(work, still.until_ms);
        this.runOnceFree(work);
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
      if (work.workspace === null) throw new Error('the job has no workspace here');
      handle = this.runner.run(this.runnable(work.job, followup !== undefined), work.workspace, (chunk) => {
        work.tail = (work.tail + chunk).slice(-TAIL_CHARS);
        work.outputAtMs = this.clock.nowMs();
      }, followup);
    } catch (thrown) {
      work.handle = null;
      this.finish(work, { kind: 'crashed', error: messageOf(thrown), unbegun: true }, startedAt);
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
   * to the CLI that has its session, paused or not; with no session it takes the first, so those not paused come first.
   */
  private runnable(job: Job, followup: boolean): Job {
    if (job.run.kind !== 'agent') return job;
    const { model } = job.run;
    const listed = adaptersFor(job, this.policy);
    const paused = this.paused();
    const ready = listed.filter((name) => pauseOn(this.policy, name, model, paused) === undefined);
    const rest = followup || ready.length === 0 ? listed.filter((name) => !ready.includes(name)) : [];
    return { ...job, run: { ...job.run, adapters: [...ready, ...rest] } };
  }

  /**
   * Every run ends in a result. Whatever throws while it is built becomes `failed` /
   * `worker_error`; never a run left `running` with its slot taken for good.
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
          reason: 'worker_error',
          message: messageOf(thrown).slice(-SHORT_MESSAGE_CHARS),
          ...(outcome.unbegun === true ? {} : { timings: { run_ms: now - startedAt } }),
          finished_at_ms: now,
        };
        work.result = this.keep(work.job, signResult(draft, this.sealingOf(work.job.job_id), this.key, this.random));
        this.built(work, draft, startedAt);
        this.sendResult(work);
      } catch {
        // Not even a bare failure could be signed: nothing can be sent, so nothing is held.
        this.drop(work);
      }
    }
  }

  private finished(work: Work, outcome: RunOutcome, startedAt: number): void {
    if (work.stopFor === 'cancel' || this.works.get(work.job.job_id) !== work) return;
    if (work.stopFor === 'withdrawn') return this.endWithdrawn(work, startedAt);
    const collectAt = this.clock.nowMs();
    const draft = this.resultOf(work, outcome, startedAt);
    this.notePause(work.job, draft);
    const out = outcome.withheld === true ? { files: [], refs: [], unsaved: new Map() } : this.collect(work);
    // The runner says how long the inputs took; the rest, up to collecting out/, is the work.
    const fetchMs = Math.min(Math.max(0, outcome.fetch_ms ?? 0), collectAt - startedAt);
    const rest = collectAt - startedAt - fetchMs;
    // No time of running for work that never began: that is how the node knows there is nothing to go on in.
    const spent = outcome.unbegun === true ? { start_ms: rest } : { start_ms: 0, run_ms: rest };
    const timings = { fetch_ms: fetchMs, ...spent, collect_ms: this.clock.nowMs() - collectAt };
    let final: ResultDraft = { ...draft, timings, finished_at_ms: this.clock.nowMs() };
    // The limits hold whatever the status: a failed or stopped run ships out/ too, within them.
    final = out === null ? withoutFiles(final) : { ...final, files: out.files, refs: out.refs };
    if (final.status === 'done' && work.job.run.kind === 'agent' && out?.files.length === 0 && final.message === '') {
      final = { ...final, status: 'failed', reason: 'agent_no_output' };
    }
    const { envelope, withFiles } = this.sign(final);
    work.result = this.keep(work.job, envelope, withFiles && out !== null ? out.unsaved : new Map());
    this.built(work, resultInfo(envelope), startedAt);
    this.sendResult(work);
  }

  /** Nothing of a withdrawn queen's run is collected, and its folder goes before the node answers. */
  private endWithdrawn(work: Work, startedAt: number): void {
    const now = this.clock.nowMs();
    const draft: ResultDraft = {
      ...this.draft(work.job, work.seq, startedAt),
      status: 'failed',
      reason: 'cancelled',
      message: 'the worker withdrew this queen from its policy while the job ran, so the job was stopped',
      timings: { run_ms: now - startedAt },
    };
    work.result = this.keep(work.job, this.sign(draft).envelope);
    work.workspace = null;
    this.dropWorkspace(work.job.job_id);
    this.stored(work);
    this.sendResult(work);
  }

  private built(work: Work, result: { status: ResultStatus; reason?: AnyReason }, startedAt: number): void {
    this.stored(work);
    const ran_ms = this.clock.nowMs() - startedAt;
    const reason = result.reason === undefined ? {} : { reason: result.reason };
    this.onEvent({ ...this.about(work.job), kind: 'ended', seq: work.seq, status: result.status, ...reason, ran_ms });
  }

  /** The run is over and its result is what is left to send. */
  private stored(work: Work): void {
    this.setPhase(work, 'sending');
    this.store(work);
    // After the result is stored: stopped in between, the worker finds the result.
    const reason = work.result?.reason;
    this.runOver(work.job.job_id, work.seq === 0 && reason !== undefined && CLI_OUT_REASONS.includes(reason));
  }

  /** A provider that refused the run takes its models out of the offer; one that served it resets the backoff. */
  private notePause(job: Job, draft: ResultDraft): void {
    if (job.run.kind !== 'agent') return;
    const adapter = draft.claimed?.adapter ?? adaptersFor(job, this.policy)[0];
    if (adapter === undefined) return;
    const model = job.run.model ?? modelsOf(this.policy, adapter)[0];
    const models = providersOf(this.policy, adapter).find((provider) => model !== undefined && provider.models.includes(model))?.models;
    if (draft.status === 'done') this.pauses.reached(adapter, models);
    else this.pauses.note(adapter, draft.reason, this.clock.nowMs(), models);
  }

  /** The status and message the outcome stands for, before files are collected. */
  private resultOf(work: Work, outcome: RunOutcome, startedAt: number): ResultDraft {
    const base = { ...this.draft(work.job, work.seq, startedAt), ...(outcome.sandbox === undefined ? {} : { sandbox: outcome.sandbox }) };
    const agent = work.job.run.kind === 'agent';
    const claimed = 'claimed' in outcome && outcome.claimed !== undefined ? { claimed: outcome.claimed } : {};
    switch (outcome.kind) {
      case 'stopped':
        return { ...base, status: 'timeout', reason: 'wall_time', message: text(work.tail) };
      case 'refused':
        return { ...base, status: 'refused', reason: outcome.reason, message: text(outcome.message) };
      case 'crashed':
        return {
          ...base,
          ...claimed,
          status: 'failed',
          reason: outcome.reason ?? (agent ? 'agent_crashed' : 'worker_error'),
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

  /**
   * The files of `out/`, or null when they are over a limit. Measured first: what does not fit is
   * never read. Each goes to the ledger as it is read, so they are never all in memory.
   */
  private collect(work: Work): Collected | null {
    const { workspace } = work;
    if (workspace === null) return { files: [], refs: [], unsaved: new Map() };
    const listed = workspace.listOut(MAX_RESULT_FILES);
    let left = work.job.needs.max_out_bytes;
    const fits =
      listed.length <= MAX_RESULT_FILES &&
      listed.every((file) => isSafeRelativePath(file.name)) &&
      listed.reduce((sum, file) => sum + file.size, 0) <= left;
    if (!fits) return null;
    const out: Collected = { files: [], refs: [], unsaved: new Map() };
    const sealing = this.sealingOf(work.job.job_id);
    sealing?.files.clear();
    for (const { name } of listed) {
      try {
        const file = workspace.openOut(name, left);
        if (file === null) continue;
        const { clear, stored, key, held } = this.readOutFile(work.job.job_id, file, left, sealing.jobKey !== null, out.unsaved, name === 'result.json' ? MAX_REFS_BYTES : 0);
        left -= clear.size;
        if (key !== null) sealing.files.set(name, { stored, key: toBase64Url(key) });
        out.files.push({ name, ...clear });
        // From the bytes that were hashed: read again, the file could say other refs than the one the result names.
        if (held !== null) out.refs = refsIn(held);
      } catch (thrown) {
        // Grown since it was measured, by a process the job left behind.
        if (thrown instanceof NectaryError && thrown.code === 'too_large') return null;
        throw thrown;
      }
    }
    return out;
  }

  /**
   * Reads one file of `out/` once, into the ledger. What is kept, and later uploaded, is the file as
   * the node may hold it: sealed, for a sealed job. A ledger that cannot be written leaves it in memory.
   * `hold`: a file of at most so many bytes is also given back as it was read, in clear.
   */
  private readOutFile(jobId: string, file: Body, maxBytes: number, seal: boolean, unsaved: Collected['unsaved'], hold = 0): Taken {
    const read = (): { content: Iterable<Uint8Array>; done: () => Omit<Taken, 'stored'> } => {
      // New for each reading: a key seals one content only, and the file may have changed since.
      const key = seal ? this.random.bytes(32) : null;
      const hash = createHash('sha256');
      let size = 0;
      let pieces: Uint8Array[] | null = hold > 0 ? [] : null;
      const clear = function* (): Generator<Uint8Array> {
        for (const piece of piecesOf(file)) {
          size += piece.length;
          if (size > maxBytes) throw new NectaryError('too_large', `the file is over ${maxBytes} bytes`);
          hash.update(piece);
          if (size > hold) pieces = null;
          pieces?.push(piece.slice());
          yield piece;
        }
      };
      return {
        content: key === null ? clear() : sealOutFile(clear(), key),
        done: () => ({ clear: { size, sha256: hash.digest('hex') }, key, held: pieces === null ? null : new Uint8Array(Buffer.concat(pieces)) }),
      };
    };
    const first = read();
    let stored = '';
    let grown: unknown = null;
    const kept = this.inLedger(() => {
      try {
        stored = this.ledger.putFile(jobId, first.content);
      } catch (thrown) {
        if (!(thrown instanceof NectaryError) || thrown.code !== 'too_large') throw thrown;
        grown = thrown;
      }
    });
    if (grown !== null) throw grown;
    if (kept) return { ...first.done(), stored };
    const again = read();
    const bytes = new Uint8Array(Buffer.concat([...again.content]));
    stored = sha256Hex(bytes);
    unsaved.set(stored, bytes);
    return { ...again.done(), stored };
  }

  // ---- deliver ---------------------------------------------------------------------------------

  /**
   * Sends the work's result until the node takes it, on whatever lease the work has by then: the
   * live one, else the last one, where the node takes it as late if nobody else has the job.
   */
  private sendResult(work: Work): void {
    this.inBackground(this.deliver(work), `sending the result of job ${work.job.job_id}`);
  }

  private async deliver(work: Work): Promise<void> {
    const kept = work.result;
    if (kept === null || work.delivering) return;
    work.delivering = true;
    try {
      await this.sayEnd(work, kept);
      if (this.works.get(work.job.job_id) !== work) return;
      for (;;) {
        const leaseId = work.lease?.id ?? work.lastLeaseId;
        const outcome = await this.send(leaseId, work.job.queen, kept);
        if (this.works.get(work.job.job_id) !== work) return;
        if (outcome === 'accepted') return this.accepted(work, kept);
        if (outcome === 'refused') return this.drop(work);
        // The lease is over. A newer one may have come meanwhile: try there. Else hold the result
        // for the node to hand the job back, for a while.
        if (work.lease !== null && work.lease.id !== leaseId) continue;
        if (work.lease?.id === leaseId) work.lease = null;
        this.reoffer();
        this.setTimer(work, 'held', this.keepHeldMs, () => {
          if (work.lease === null && work.phase === 'sending') this.drop(work);
        });
        return;
      }
    } finally {
      work.delivering = false;
    }
  }

  /**
   * The end of the output, to the node before the result: work that is over between two beats would
   * leave only what the last one carried. Once for each result, and not retried: the result does not wait for it.
   */
  private async sayEnd(work: Work, kept: KeptResult): Promise<void> {
    if (work.saidEndOf === kept) return;
    work.saidEndOf = kept;
    // With nothing printed here (a result carried over a restart), a beat would put nothing over what the node has.
    // One whose folder will be kept has that to say all the same: whoever waits for the job asks as soon as it ends.
    if (work.lease === null || (work.tail === '' && !this.willKeep(work)) || work.phase !== 'sending') return;
    await this.beat(work, work.lease);
  }

  private accepted(work: Work, kept: KeptResult): void {
    kept.unsaved.clear();
    if (!this.willKeep(work)) return this.drop(work, true);
    this.setPhase(work, 'idle');
    this.store(work);
    this.startWaiting();
    this.dropWhenIdleFor(work, this.policy.keep_idle_ms);
    // Not a period later: a job that went back to the queue has its folder dropped at once, and any other is known to be kept.
    if (this.works.get(work.job.job_id) === work && work.lease !== null && !work.beating) {
      this.inBackground(this.beat(work, work.lease), `heartbeat of job ${work.job.job_id}`);
    }
  }

  /** Whether the folder stays for a follow-up once the node has the result. Only the queen's close or cancel, or this worker's own limits, end it: never an error. */
  private willKeep(work: Work): boolean {
    return (
      work.result !== null &&
      leavesFolder(work.result) &&
      work.job.run.kind === 'agent' &&
      work.lease !== null &&
      work.workspace !== null &&
      !work.cancelled &&
      misfitReason(work.job, this.policy) === null
    );
  }

  private dropWhenIdleFor(work: Work, ms: number): void {
    const seq = work.seq;
    this.setTimer(work, 'idle', Math.max(0, ms), () => {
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
  private async send(leaseId: string, queen: KeyId, kept: KeptResult): Promise<'accepted' | 'expired' | 'refused'> {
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
          // Whether the worker has them is known as each is read: they may not all fit in memory.
          // Uploaded and still missing: the node is not keeping them. Wait before trying again.
          const key = [...hashes].sort().join(',');
          sameMissing = key === lastMissing ? sameMissing + 1 : 1;
          lastMissing = key;
          if (sameMissing >= 2) await this.sleep(this.retry.maxMs);
          for (const hash of hashes) {
            const bytes = kept.unsaved.get(hash) ?? this.ledger.getFile(kept.job_id, hash);
            if (bytes === null) return 'refused';
            try {
              await this.withRetry(() => this.link.putBlob(queen, hash, bytes));
            } catch {
              await this.sleep(this.retry.maxMs);
              break;
            }
          }
          continue;
        }
        return error.code === 'lease_expired' ? 'expired' : 'refused';
      }
    }
  }

  // ---- heartbeat -------------------------------------------------------------------------------

  private beatAll(): void {
    for (const work of this.works.values()) if (work.lease !== null && !work.beating) this.inBackground(this.beat(work, work.lease), `heartbeat of job ${work.job.job_id}`);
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
      // The lease is over (or was never this worker's). Work still running goes on and is offered
      // to the node as held; a workspace kept only for a follow-up has nothing left to wait for.
      if (work.lease === lease) work.lease = null;
      this.reoffer();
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
        return { phase: 'starting', ...this.tailOf(work) };
      case 'running':
        return { phase: 'running', ...this.tailOf(work) };
      case 'sending':
        return { phase: 'collecting', ...(work.tail === '' ? {} : this.tailOf(work)), ...(this.willKeep(work) ? { keep_ms: this.policy.keep_idle_ms } : {}) };
      case 'idle':
        return { phase: 'idle', keep_ms: Math.max(0, work.sinceMs + this.policy.keep_idle_ms - this.clock.nowMs()) };
    }
  }

  /** What the work last printed, as the node may carry it: sealed for the queen. */
  private tailOf(work: Work): Pick<Progress, 'sealed_tail'> {
    const sealing = this.sealingOf(work.job.job_id);
    return { sealed_tail: sealedTail(sealing, work.job.job_id, this.key.id, work.tail, this.random) };
  }

  /**
   * A follow-up or a cancel from the queen, through the node. Acted on only once it verifies as
   * the queen's own and names this job; then acknowledged. Returns its hash when handled.
   */
  private onDelivery(work: Work, envelope: Envelope): string | null {
    let opened;
    try {
      opened = open(envelope);
    } catch {
      return null;
    }
    if (opened.key !== work.job.queen || !('job_id' in opened.payload) || opened.payload.job_id !== work.job.job_id) {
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
    if (opened.kind === 'sealed_followup') {
      const sealing = this.sealingOf(work.job.job_id);
      const followup = takeFollowup(envelope, sealing);
      if (followup === null) return null;
      if (work.phase !== 'idle' || followup.seq !== work.seq + 1) return null;
      // It must continue from the result this worker delivered, and still be wanted.
      if (work.result === null || followup.prev_result !== work.result.sha256) return null;
      try {
        assertNotExpired(followup.expires_at_ms, this.clock.nowMs());
      } catch {
        return null;
      }
      work.handled.add(sha);
      work.acks.add(sha);
      work.seq = followup.seq;
      sealing.followup = sha;
      this.goesOn(work.job.job_id);
      work.result = null;
      // From here the workspace is no longer the one that result left: a restart cannot carry on from it.
      this.inLedger(() => this.ledger.dropWork(work.job.job_id));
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
      worker: this.key.id,
      status: 'done',
      started_at_ms: startedAt,
      finished_at_ms: this.clock.nowMs(),
    };
  }

  /** A result for work that never ran here: refused by policy, or a run whose result is gone. */
  private refusal(job: Job, status: 'refused' | 'failed', reason: AnyReason, message = ''): Envelope {
    const now = this.clock.nowMs();
    const draft: AnyResultDraft = { ...this.draft(job, 0, now), status, reason, finished_at_ms: now };
    return this.sign({ ...draft, message: message.slice(-SHORT_MESSAGE_CHARS) }).envelope;
  }

  /**
   * Signs the result, giving up what makes it unsignable one step at a time: refs the schema
   * refuses (from `out/result.json`), then a message too long for the payload, then the files.
   */
  private sign(draft: AnyResultDraft): { envelope: Envelope; withFiles: boolean } {
    const noRefs = { ...draft, refs: [] };
    const short = { ...noRefs, message: (draft.message ?? '').slice(-SHORT_MESSAGE_CHARS) };
    const tries: Array<[AnyResultDraft, boolean]> = [
      [draft, true],
      [noRefs, true],
      [short, true],
      [withoutFiles(short as ResultDraft), false],
    ];
    const sealing = this.sealingOf(draft.job_id);
    let last: unknown;
    for (const [candidate, withFiles] of tries) {
      try {
        return { envelope: signResult(candidate, sealing, this.key, this.random), withFiles };
      } catch (thrown) {
        last = thrown;
      }
    }
    throw last;
  }

  private keep(job: Job, envelope: Envelope, unsaved = new Map<string, Uint8Array>()): KeptResult {
    const { sha256, status, reason, seq, ran, hasFiles } = resultInfo(envelope);
    const kept: KeptResult = { job_id: job.job_id, envelope, sha256, status, reason, seq, ran, hasFiles, unsaved };
    this.answers.delete(job.job_id);
    this.answers.set(job.job_id, kept);
    // The oldest results are forgotten first; their job_ids stay, so they are never run again.
    const withResult = [...this.answers].filter(([, value]) => value !== null);
    for (const [jobId] of withResult.slice(0, Math.max(0, withResult.length - this.keepResults))) {
      this.answers.set(jobId, null);
    }
    return kept;
  }

  /** The SHA-256 of the job payload as it was signed, which is what a result must name. */
  private jobSha(job: Job): string {
    const sha = this.jobShas.get(job.job_id);
    if (sha === undefined) throw new NectaryError('internal', 'a result for a job never verified here');
    return sha;
  }

  private drop(work: Work, delivered = false): void {
    if (this.works.get(work.job.job_id) !== work) return;
    this.works.delete(work.job.job_id);
    this.inLedger(() => this.ledger.dropWork(work.job.job_id));
    // Stopped here on purpose, not cut by a restart.
    if (work.phase === 'running') this.runOver(work.job.job_id);
    // Its files go with it, so if the node never took them the result cannot answer the job again.
    if (work.phase === 'sending' && !delivered && work.result?.hasFiles === true) this.answers.set(work.job.job_id, null);
    for (const cancel of work.timers.values()) cancel();
    try {
      work.handle?.stop();
    } catch (thrown) {
      this.onProblem(`stopping job ${work.job.job_id}: ${messageOf(thrown)}`);
    }
    this.dropWorkspace(work.job.job_id);
    this.startWaiting();
    this.reoffer();
  }

  private dropWorkspace(jobId: string): void {
    try {
      this.workspaces.drop(jobId);
    } catch (thrown) {
      this.onProblem(`dropping the workspace of job ${jobId}: ${messageOf(thrown)}`);
    }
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

/** What `out/` holds, already in the ledger but for the files it could not take. */
interface Collected {
  files: Array<OutFile & { sha256: string }>;
  refs: Array<{ kind: string }>;
  unsaved: Map<string, Uint8Array>;
}

function text(value: string): string {
  return value.slice(-MAX_TEXT_CHARS);
}

/** One file of `out/`, read: what it is, and as what it is kept. */
interface Taken {
  clear: { size: number; sha256: string };
  stored: string;
  key: Uint8Array | null;
  /** The file in clear, as it was hashed, when it was asked for and is small enough. */
  held: Uint8Array | null;
}

/** Refs go in the signed payload, which is smaller than this: a longer `result.json` is only a file. */
const MAX_REFS_BYTES = 1024 * 1024;

/** The refs a job declared in `out/result.json`, if that file holds `{"refs": [...]}`. */
function refsIn(bytes: Uint8Array): Array<{ kind: string }> {
  try {
    const parsed = JSON.parse(fromUtf8(bytes)) as { refs?: unknown };
    return Array.isArray(parsed.refs) ? (parsed.refs as Array<{ kind: string }>) : [];
  } catch {
    return [];
  }
}
