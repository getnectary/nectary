// Where the node keeps everything. Callers see only the `Store` interface, so a SQLite store can
// replace `MemoryStore` later without touching them.
//
// Every record carries its `queen`, and every queen-side read takes the queen: a queen can
// never read another queen's records. Lease lookups by `lease_id` are the exception, because the
// worker that holds a lease does not know the queen; the caller checks the worker. Worker records
// are the other: a worker serves several queens, and what it offers is the node's to know.
//
// The store keeps what it is given and decides nothing: state changes go through `transition` in
// the caller. Records are copied in and out, as a database would, so a caller that mutates an
// object it got back changes nothing stored.

import {
  NectaryError,
  sha256Hex,
  type Envelope,
  type JobEvent,
  type JobState,
  type KeyId,
  type ResultStatus,
} from '../protocol/index.ts';
import { joined, piecesOf, type Pieces } from './blob.ts';
import type { CheckedOffer, Progress } from './wire.ts';

export interface TimelineEntry {
  at_ms: number;
  event: JobEvent;
  from: JobState;
  to: JobState;
}

export interface JobRecord {
  queen: KeyId;
  job_id: string;
  envelope: Envelope;
  /** SHA-256 of the job payload: the job's identity in results and follow-ups. */
  sha256: string;
  state: JobState;
  /** When the node accepted the job: the start of its first state, before any transition. */
  submitted_at_ms: number;
  attempts_used: number;
  timeline: TimelineEntry[];
}

export interface LeaseRecord {
  queen: KeyId;
  lease_id: string;
  job_id: string;
  worker: KeyId;
  /** The worker's own id for the claim that produced this lease; a repeated claim finds it. */
  claim_id: string;
  /** 1 for the job's first lease, then one more per claim: the highest is the latest. */
  attempt: number;
  deadline_ms: number;
  /** Last heartbeat counter accepted. */
  counter: number;
  /** What the worker last reported, unsigned. Shown to the queen, never trusted. */
  progress: Progress | null;
  /** When the node last accepted a heartbeat on this lease; null before the first. */
  beat_at_ms: number | null;
  /**
   * When the work last printed something new: the first beat in phase `running`, then every
   * running beat whose tail differs from the one before. Null while the work has not started, and again once a
   * result is in, so a follow-up starts its own count.
   */
  output_at_ms: number | null;
  /** The `stalled` event was emitted and no `resumed` since. Kept so a restart does not repeat it. */
  stalled: boolean;
  /**
   * The node's backstop for `max_wall_s`: past this instant an `active` lease ends and the job is
   * lost, however well its worker beats. Set when the lease becomes active and again at its first
   * running beat; null while `idle` or `ended`. Never moved by a restart.
   */
  hold_until_ms: number | null;
  status: LeaseStatus;
  /** Signed envelopes for the worker, repeated on every heartbeat until it acknowledges them. */
  pending: Delivery[];
}

/**
 * `active`: the worker is doing the work, and its silence moves the job.
 * `idle`: the work is delivered and the worker keeps the workspace, so a follow-up can still reach
 * it. Its silence ends the lease and leaves the job as it is.
 * `ended`: by result, expiry, cancel or close. The worker must stop and drop the workspace.
 */
export type LeaseStatus = 'active' | 'idle' | 'ended';

export interface Delivery {
  sha256: string;
  envelope: Envelope;
}

export interface ResultRecord {
  queen: KeyId;
  job_id: string;
  lease_id: string;
  seq: number;
  envelope: Envelope;
  sha256: string;
  worker: KeyId;
  status: ResultStatus;
  /** Arrived after its lease had ended. Kept, because a late result is still worth having. */
  late: boolean;
}

/**
 * A claim the node answered, kept so a copy of it that the network delivers later gets the same
 * answer: the lease it handed out, or none. Without it, a copy of a claim answered null would take
 * a job that arrived since, under a lease nobody hears of.
 */
export interface ClaimRecord {
  worker: KeyId;
  claim_id: string;
  lease_id: string | null;
  at_ms: number;
}

/** A worker the node has heard from: what it offered in its last claim, and when it last called. */
export interface WorkerRecord {
  worker: KeyId;
  offer: CheckedOffer;
  /** Last claim or heartbeat. */
  seen_ms: number;
}

export interface FollowupRecord {
  queen: KeyId;
  job_id: string;
  seq: number;
  envelope: Envelope;
  sha256: string;
}

interface EventBase {
  /** 1 for a queen's first event, then each event takes the next number. */
  cursor: number;
  at_ms: number;
  job_id: string;
}

export type NodeEvent =
  | (EventBase & { kind: 'submitted' })
  | (EventBase & { kind: 'state'; event: JobEvent; from: JobState; to: JobState })
  /** The work printed nothing for the job's `stall_s`. It keeps running: the queen decides. */
  | (EventBase & { kind: 'stalled'; worker: KeyId; quiet_ms: number })
  /** A stalled job printed something again. */
  | (EventBase & { kind: 'resumed'; worker: KeyId; quiet_ms: number });

type WithoutCursor<T> = T extends unknown ? Omit<T, 'cursor'> : never;
export type NewEvent = WithoutCursor<NodeEvent>;

export interface BlobWriter {
  write(bytes: Uint8Array): void;
  /** Throws `hash_mismatch`, keeping nothing, unless SHA-256 of what was written is `sha256`. */
  finish(sha256: string): void;
  /** Forgets what was written. Safe to call at any point; after `finish` it changes nothing. */
  drop(): void;
}

export interface Store {
  /**
   * Runs `fn` so that either all its writes happen or none do. A call inside another transaction
   * joins it. Every change that touches two records (job and event, lease and job) goes through here.
   */
  transaction<T>(fn: () => T): T;

  /** Inserts or replaces the job with the same queen and job_id. */
  putJob(job: JobRecord): void;
  getJob(queen: KeyId, jobId: string): JobRecord | null;
  /** Of those states only, when given: a claim has no use for the closed ones. */
  listJobs(queen: KeyId, states?: readonly JobState[]): JobRecord[];
  /** How many `listJobs` would give, with none of them read. */
  countJobs(queen: KeyId, states?: readonly JobState[]): number;
  /** Queens with at least one job, in the order they first appeared. */
  listQueens(): KeyId[];
  /**
   * Forgets a job for good: the job, its leases, results and follow-ups, and its events, except
   * the queen's latest event, so the next one still gets the next cursor. Blobs are the
   * caller's to delete.
   */
  deleteJob(queen: KeyId, jobId: string): void;

  /** Inserts or replaces the lease with the same lease_id. */
  putLease(lease: LeaseRecord): void;
  getLease(leaseId: string): LeaseRecord | null;
  findLeaseByClaim(worker: KeyId, claimId: string): LeaseRecord | null;
  listLeases(queen: KeyId, jobId: string): LeaseRecord[];

  /** Keyed by (worker, claim_id). A second put with the same key keeps the first and returns it. */
  putClaim(claim: ClaimRecord): ClaimRecord;
  getClaim(worker: KeyId, claimId: string): ClaimRecord | null;
  /** Forgets the claims answered before `beforeMs`. */
  pruneClaims(beforeMs: number): void;

  /** Keyed by (lease_id, seq). A second put with the same key keeps the first and returns it. */
  putResult(result: ResultRecord): ResultRecord;
  listResults(queen: KeyId, jobId: string): ResultRecord[];
  deleteResults(queen: KeyId, jobId: string): void;

  /** Keyed by (queen, job_id, seq). A second put with the same key keeps the first and returns it. */
  putFollowup(followup: FollowupRecord): FollowupRecord;
  /** Oldest seq first. */
  listFollowups(queen: KeyId, jobId: string): FollowupRecord[];

  /** Throws `hash_mismatch` unless SHA-256 of `bytes` is `sha256`. Storing it again is a no-op. */
  putBlob(queen: KeyId, sha256: string, bytes: Uint8Array): void;
  getBlob(queen: KeyId, sha256: string): Uint8Array | null;
  /** A blob that comes in pieces. Nothing of it can be read, nor counts as the queen's, until `finish`. */
  newBlob(queen: KeyId): BlobWriter;
  /** The same blob as `getBlob`, read a piece at a time. */
  openBlob(queen: KeyId, sha256: string): Pieces | null;
  deleteBlob(queen: KeyId, sha256: string): void;
  /** Bytes of all the queen's blobs together. */
  blobBytes(queen: KeyId): number;
  /** Of every queen together. */
  allBlobBytes(): number;
  /**
   * Notes that a worker stored this blob and no result has named it yet: it counts against the worker,
   * not the queen. Gone with the blob, or once `settleBlobs` says whose it is.
   */
  putUpload(queen: KeyId, sha256: string, worker: KeyId): void;
  /** The blobs are the queen's from now on. */
  settleBlobs(queen: KeyId, sha256s: string[]): void;
  /** Blobs of the queen waiting for a result to name them, of that worker or of all. */
  listUploads(queen: KeyId, worker?: KeyId): Array<{ sha256: string; size: number }>;
  /** Every blob of every queen, by name only. */
  listBlobs(): Array<{ queen: KeyId; sha256: string }>;

  /** Inserts or replaces the record of that worker. */
  putWorker(worker: WorkerRecord): void;
  getWorker(worker: KeyId): WorkerRecord | null;
  /** In the order they first called. */
  listWorkers(): WorkerRecord[];

  /** Appends one event and gives it the queen's next cursor. */
  appendEvent(queen: KeyId, event: NewEvent): NodeEvent;
  /** Events with a cursor greater than `afterCursor`, oldest first. */
  listEvents(queen: KeyId, afterCursor: number): NodeEvent[];
  /**
   * Calls `listener` with a queen once events appended for it are committed: right after the
   * append, or after the outermost transaction succeeds. Never for a transaction that failed, so a
   * listener never sees an event that was undone.
   */
  onEvents(listener: (queen: KeyId) => void): void;
}

function key(...parts: string[]): string {
  return parts.join('\u0000');
}

function restore<K, V>(target: Map<K, V>, saved: Map<K, V>): void {
  target.clear();
  for (const [k, v] of saved) target.set(k, v);
}

export class MemoryStore implements Store {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly queens: KeyId[] = [];
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly claims = new Map<string, ClaimRecord>();
  private readonly results = new Map<string, ResultRecord>();
  private readonly followups = new Map<string, FollowupRecord>();
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly uploads = new Map<string, { queen: KeyId; sha256: string; worker: KeyId }>();
  private readonly workers = new Map<KeyId, WorkerRecord>();
  private readonly events = new Map<KeyId, NodeEvent[]>();
  private inTransaction = false;
  private readonly listeners: ((queen: KeyId) => void)[] = [];
  /** Queens with events appended in the open transaction, told to listeners on commit. */
  private unannounced = new Set<KeyId>();

  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    // Records are never mutated in place, so shallow copies of the maps are a full snapshot.
    const saved = {
      jobs: new Map(this.jobs),
      queens: [...this.queens],
      leases: new Map(this.leases),
      claims: new Map(this.claims),
      results: new Map(this.results),
      followups: new Map(this.followups),
      blobs: new Map(this.blobs),
      uploads: new Map(this.uploads),
      workers: new Map(this.workers),
      events: new Map([...this.events].map(([queen, list]) => [queen, [...list]] as const)),
    };
    this.inTransaction = true;
    let committed = false;
    try {
      const value = fn();
      committed = true;
      return value;
    } catch (error) {
      restore(this.jobs, saved.jobs);
      this.queens.splice(0, this.queens.length, ...saved.queens);
      restore(this.leases, saved.leases);
      restore(this.claims, saved.claims);
      restore(this.results, saved.results);
      restore(this.followups, saved.followups);
      restore(this.blobs, saved.blobs);
      restore(this.uploads, saved.uploads);
      restore(this.workers, saved.workers);
      restore(this.events, saved.events);
      throw error;
    } finally {
      this.inTransaction = false;
      const queens = [...this.unannounced];
      this.unannounced = new Set();
      if (committed) for (const queen of queens) this.announce(queen);
    }
  }

  onEvents(listener: (queen: KeyId) => void): void {
    this.listeners.push(listener);
  }

  private announce(queen: KeyId): void {
    for (const listener of this.listeners) listener(queen);
  }

  putJob(job: JobRecord): void {
    if (!this.queens.includes(job.queen)) this.queens.push(job.queen);
    this.jobs.set(key(job.queen, job.job_id), structuredClone(job));
  }

  getJob(queen: KeyId, jobId: string): JobRecord | null {
    const job = this.jobs.get(key(queen, jobId));
    return job === undefined ? null : structuredClone(job);
  }

  listJobs(queen: KeyId, states?: readonly JobState[]): JobRecord[] {
    return [...this.jobs.values()].filter((job) => job.queen === queen && (states === undefined || states.includes(job.state))).map((job) => structuredClone(job));
  }

  countJobs(queen: KeyId, states?: readonly JobState[]): number {
    return [...this.jobs.values()].filter((job) => job.queen === queen && (states === undefined || states.includes(job.state))).length;
  }

  listQueens(): KeyId[] {
    const withJobs = new Set([...this.jobs.values()].map((job) => job.queen));
    return this.queens.filter((queen) => withJobs.has(queen));
  }

  deleteJob(queen: KeyId, jobId: string): void {
    this.jobs.delete(key(queen, jobId));
    for (const [id, lease] of this.leases) if (lease.queen === queen && lease.job_id === jobId) this.leases.delete(id);
    this.deleteResults(queen, jobId);
    for (const [id, followup] of this.followups) {
      if (followup.queen === queen && followup.job_id === jobId) this.followups.delete(id);
    }
    const list = this.events.get(queen) ?? [];
    const latest = list.at(-1);
    this.events.set(queen, list.filter((event) => event.job_id !== jobId || event === latest));
  }

  putLease(lease: LeaseRecord): void {
    this.leases.set(lease.lease_id, structuredClone(lease));
  }

  getLease(leaseId: string): LeaseRecord | null {
    const lease = this.leases.get(leaseId);
    return lease === undefined ? null : structuredClone(lease);
  }

  findLeaseByClaim(worker: KeyId, claimId: string): LeaseRecord | null {
    for (const lease of this.leases.values()) {
      if (lease.worker === worker && lease.claim_id === claimId) return structuredClone(lease);
    }
    return null;
  }

  listLeases(queen: KeyId, jobId: string): LeaseRecord[] {
    return [...this.leases.values()]
      .filter((lease) => lease.queen === queen && lease.job_id === jobId)
      .map((lease) => structuredClone(lease));
  }

  putClaim(claim: ClaimRecord): ClaimRecord {
    const id = key(claim.worker, claim.claim_id);
    const existing = this.claims.get(id);
    if (existing !== undefined) return structuredClone(existing);
    this.claims.set(id, structuredClone(claim));
    return structuredClone(claim);
  }

  getClaim(worker: KeyId, claimId: string): ClaimRecord | null {
    const claim = this.claims.get(key(worker, claimId));
    return claim === undefined ? null : structuredClone(claim);
  }

  pruneClaims(beforeMs: number): void {
    for (const [id, claim] of this.claims) {
      if (claim.at_ms < beforeMs) this.claims.delete(id);
    }
  }

  putResult(result: ResultRecord): ResultRecord {
    const id = key(result.lease_id, String(result.seq));
    const existing = this.results.get(id);
    if (existing !== undefined) return structuredClone(existing);
    this.results.set(id, structuredClone(result));
    return structuredClone(result);
  }

  listResults(queen: KeyId, jobId: string): ResultRecord[] {
    return [...this.results.values()]
      .filter((result) => result.queen === queen && result.job_id === jobId)
      .map((result) => structuredClone(result));
  }

  deleteResults(queen: KeyId, jobId: string): void {
    for (const [id, result] of this.results) {
      if (result.queen === queen && result.job_id === jobId) this.results.delete(id);
    }
  }

  putFollowup(followup: FollowupRecord): FollowupRecord {
    const id = key(followup.queen, followup.job_id, String(followup.seq));
    const existing = this.followups.get(id);
    if (existing !== undefined) return structuredClone(existing);
    this.followups.set(id, structuredClone(followup));
    return structuredClone(followup);
  }

  listFollowups(queen: KeyId, jobId: string): FollowupRecord[] {
    return [...this.followups.values()]
      .filter((followup) => followup.queen === queen && followup.job_id === jobId)
      .sort((a, b) => a.seq - b.seq)
      .map((followup) => structuredClone(followup));
  }

  newBlob(queen: KeyId): BlobWriter {
    const pieces: Uint8Array[] = [];
    return {
      write: (bytes) => void pieces.push(new Uint8Array(bytes)),
      finish: (sha256) => this.putBlob(queen, sha256, joined({ size: 0, read: () => pieces })),
      drop: () => void pieces.splice(0),
    };
  }

  openBlob(queen: KeyId, sha256: string): Pieces | null {
    const bytes = this.blobs.get(key(queen, sha256));
    return bytes === undefined ? null : { size: bytes.length, read: () => piecesOf(bytes) };
  }

  putBlob(queen: KeyId, sha256: string, bytes: Uint8Array): void {
    if (sha256Hex(bytes) !== sha256) {
      throw new NectaryError('hash_mismatch', 'blob bytes do not match their SHA-256', {
        details: { sha256 },
      });
    }
    const id = key(queen, sha256);
    if (!this.blobs.has(id)) this.blobs.set(id, new Uint8Array(bytes));
  }

  getBlob(queen: KeyId, sha256: string): Uint8Array | null {
    const bytes = this.blobs.get(key(queen, sha256));
    return bytes === undefined ? null : new Uint8Array(bytes);
  }

  deleteBlob(queen: KeyId, sha256: string): void {
    this.blobs.delete(key(queen, sha256));
    this.uploads.delete(key(queen, sha256));
  }

  putUpload(queen: KeyId, sha256: string, worker: KeyId): void {
    this.uploads.set(key(queen, sha256), { queen, sha256, worker });
  }

  settleBlobs(queen: KeyId, sha256s: string[]): void {
    for (const sha256 of sha256s) this.uploads.delete(key(queen, sha256));
  }

  listUploads(queen: KeyId, worker?: KeyId): Array<{ sha256: string; size: number }> {
    return [...this.uploads.values()]
      .filter((upload) => upload.queen === queen && (worker === undefined || upload.worker === worker))
      .map(({ sha256 }) => ({ sha256, size: this.blobs.get(key(queen, sha256))?.length ?? 0 }));
  }

  blobBytes(queen: KeyId): number {
    let total = 0;
    for (const [id, bytes] of this.blobs) if (id.startsWith(key(queen, ''))) total += bytes.length;
    return total;
  }

  allBlobBytes(): number {
    let total = 0;
    for (const bytes of this.blobs.values()) total += bytes.length;
    return total;
  }

  listBlobs(): Array<{ queen: KeyId; sha256: string }> {
    // A SHA-256 is 64 characters, whatever comes before it.
    return [...this.blobs.keys()].map((id) => ({ queen: id.slice(0, -64 - (key('', '').length)), sha256: id.slice(-64) }));
  }

  putWorker(worker: WorkerRecord): void {
    this.workers.set(worker.worker, structuredClone(worker));
  }

  getWorker(worker: KeyId): WorkerRecord | null {
    const record = this.workers.get(worker);
    return record === undefined ? null : structuredClone(record);
  }

  listWorkers(): WorkerRecord[] {
    return [...this.workers.values()].map((record) => structuredClone(record));
  }

  appendEvent(queen: KeyId, event: NewEvent): NodeEvent {
    const list = this.events.get(queen) ?? [];
    const stored = { ...structuredClone(event), cursor: (list.at(-1)?.cursor ?? 0) + 1 } as NodeEvent;
    list.push(stored);
    this.events.set(queen, list);
    if (this.inTransaction) this.unannounced.add(queen);
    else this.announce(queen);
    return structuredClone(stored);
  }

  listEvents(queen: KeyId, afterCursor: number): NodeEvent[] {
    return (this.events.get(queen) ?? [])
      .filter((event) => event.cursor > afterCursor)
      .map((event) => structuredClone(event));
  }
}
