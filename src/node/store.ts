// Where the node keeps everything. Callers see only the `Store` interface, so a SQLite store can
// replace `MemoryStore` later without touching them.
//
// Every record carries its `project`, and every project-side read takes the project: a project can
// never read another project's records. Lease lookups by `lease_id` are the exception, because the
// donor that holds a lease does not know the project; the caller checks the donor. Donor records
// are the other: a donor serves several projects, and what it offers is the node's to know.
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
  project: KeyId;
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
  project: KeyId;
  lease_id: string;
  job_id: string;
  donor: KeyId;
  /** The donor's own id for the claim that produced this lease; a repeated claim finds it. */
  claim_id: string;
  /** 1 for the job's first lease, then one more per claim: the highest is the latest. */
  attempt: number;
  deadline_ms: number;
  /** Last heartbeat counter accepted. */
  counter: number;
  /** What the donor last reported, unsigned. Shown to the project, never trusted. */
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
   * lost, however well its donor beats. Set when the lease becomes active and again at its first
   * running beat; null while `idle` or `ended`. Never moved by a restart.
   */
  hold_until_ms: number | null;
  status: LeaseStatus;
  /** Signed envelopes for the donor, repeated on every heartbeat until it acknowledges them. */
  pending: Delivery[];
}

/**
 * `active`: the donor is doing the work, and its silence moves the job.
 * `idle`: the work is delivered and the donor keeps the workspace, so a follow-up can still reach
 * it. Its silence ends the lease and leaves the job as it is.
 * `ended`: by result, expiry, cancel or close. The donor must stop and drop the workspace.
 */
export type LeaseStatus = 'active' | 'idle' | 'ended';

export interface Delivery {
  sha256: string;
  envelope: Envelope;
}

export interface ResultRecord {
  project: KeyId;
  job_id: string;
  lease_id: string;
  seq: number;
  envelope: Envelope;
  sha256: string;
  donor: KeyId;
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
  donor: KeyId;
  claim_id: string;
  lease_id: string | null;
  at_ms: number;
}

/** A donor the node has heard from: what it offered in its last claim, and when it last called. */
export interface DonorRecord {
  donor: KeyId;
  offer: CheckedOffer;
  /** Last claim or heartbeat. */
  seen_ms: number;
}

export interface FollowupRecord {
  project: KeyId;
  job_id: string;
  seq: number;
  envelope: Envelope;
  sha256: string;
}

interface EventBase {
  /** 1 for a project's first event, then each event takes the next number. */
  cursor: number;
  at_ms: number;
  job_id: string;
}

export type NodeEvent =
  | (EventBase & { kind: 'submitted' })
  | (EventBase & { kind: 'state'; event: JobEvent; from: JobState; to: JobState })
  /** The work printed nothing for the job's `stall_s`. It keeps running: the project decides. */
  | (EventBase & { kind: 'stalled'; donor: KeyId; quiet_ms: number })
  /** A stalled job printed something again. */
  | (EventBase & { kind: 'resumed'; donor: KeyId; quiet_ms: number });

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

  /** Inserts or replaces the job with the same project and job_id. */
  putJob(job: JobRecord): void;
  getJob(project: KeyId, jobId: string): JobRecord | null;
  /** Of those states only, when given: a claim has no use for the closed ones. */
  listJobs(project: KeyId, states?: readonly JobState[]): JobRecord[];
  /** How many `listJobs` would give, with none of them read. */
  countJobs(project: KeyId, states?: readonly JobState[]): number;
  /** Projects with at least one job, in the order they first appeared. */
  listProjects(): KeyId[];
  /**
   * Forgets a job for good: the job, its leases, results and follow-ups, and its events, except
   * the project's latest event, so the next one still gets the next cursor. Blobs are the
   * caller's to delete.
   */
  deleteJob(project: KeyId, jobId: string): void;

  /** Inserts or replaces the lease with the same lease_id. */
  putLease(lease: LeaseRecord): void;
  getLease(leaseId: string): LeaseRecord | null;
  findLeaseByClaim(donor: KeyId, claimId: string): LeaseRecord | null;
  listLeases(project: KeyId, jobId: string): LeaseRecord[];

  /** Keyed by (donor, claim_id). A second put with the same key keeps the first and returns it. */
  putClaim(claim: ClaimRecord): ClaimRecord;
  getClaim(donor: KeyId, claimId: string): ClaimRecord | null;
  /** Forgets the claims answered before `beforeMs`. */
  pruneClaims(beforeMs: number): void;

  /** Keyed by (lease_id, seq). A second put with the same key keeps the first and returns it. */
  putResult(result: ResultRecord): ResultRecord;
  listResults(project: KeyId, jobId: string): ResultRecord[];
  deleteResults(project: KeyId, jobId: string): void;

  /** Keyed by (project, job_id, seq). A second put with the same key keeps the first and returns it. */
  putFollowup(followup: FollowupRecord): FollowupRecord;
  /** Oldest seq first. */
  listFollowups(project: KeyId, jobId: string): FollowupRecord[];

  /** Throws `hash_mismatch` unless SHA-256 of `bytes` is `sha256`. Storing it again is a no-op. */
  putBlob(project: KeyId, sha256: string, bytes: Uint8Array): void;
  getBlob(project: KeyId, sha256: string): Uint8Array | null;
  /** A blob that comes in pieces. Nothing of it can be read, nor counts as the project's, until `finish`. */
  newBlob(project: KeyId): BlobWriter;
  /** The same blob as `getBlob`, read a piece at a time. */
  openBlob(project: KeyId, sha256: string): Pieces | null;
  deleteBlob(project: KeyId, sha256: string): void;
  /** Bytes of all the project's blobs together. */
  blobBytes(project: KeyId): number;
  /** Of every project together. */
  allBlobBytes(): number;
  /**
   * Notes that a donor stored this blob and no result has named it yet: it counts against the donor,
   * not the project. Gone with the blob, or once `settleBlobs` says whose it is.
   */
  putUpload(project: KeyId, sha256: string, donor: KeyId): void;
  /** The blobs are the project's from now on. */
  settleBlobs(project: KeyId, sha256s: string[]): void;
  /** Blobs of the project waiting for a result to name them, of that donor or of all. */
  listUploads(project: KeyId, donor?: KeyId): Array<{ sha256: string; size: number }>;
  /** Every blob of every project, by name only. */
  listBlobs(): Array<{ project: KeyId; sha256: string }>;

  /** Inserts or replaces the record of that donor. */
  putDonor(donor: DonorRecord): void;
  getDonor(donor: KeyId): DonorRecord | null;
  /** In the order they first called. */
  listDonors(): DonorRecord[];

  /** Appends one event and gives it the project's next cursor. */
  appendEvent(project: KeyId, event: NewEvent): NodeEvent;
  /** Events with a cursor greater than `afterCursor`, oldest first. */
  listEvents(project: KeyId, afterCursor: number): NodeEvent[];
  /**
   * Calls `listener` with a project once events appended for it are committed: right after the
   * append, or after the outermost transaction succeeds. Never for a transaction that failed, so a
   * listener never sees an event that was undone.
   */
  onEvents(listener: (project: KeyId) => void): void;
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
  private readonly projects: KeyId[] = [];
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly claims = new Map<string, ClaimRecord>();
  private readonly results = new Map<string, ResultRecord>();
  private readonly followups = new Map<string, FollowupRecord>();
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly uploads = new Map<string, { project: KeyId; sha256: string; donor: KeyId }>();
  private readonly donors = new Map<KeyId, DonorRecord>();
  private readonly events = new Map<KeyId, NodeEvent[]>();
  private inTransaction = false;
  private readonly listeners: ((project: KeyId) => void)[] = [];
  /** Projects with events appended in the open transaction, told to listeners on commit. */
  private unannounced = new Set<KeyId>();

  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    // Records are never mutated in place, so shallow copies of the maps are a full snapshot.
    const saved = {
      jobs: new Map(this.jobs),
      projects: [...this.projects],
      leases: new Map(this.leases),
      claims: new Map(this.claims),
      results: new Map(this.results),
      followups: new Map(this.followups),
      blobs: new Map(this.blobs),
      uploads: new Map(this.uploads),
      donors: new Map(this.donors),
      events: new Map([...this.events].map(([project, list]) => [project, [...list]] as const)),
    };
    this.inTransaction = true;
    let committed = false;
    try {
      const value = fn();
      committed = true;
      return value;
    } catch (error) {
      restore(this.jobs, saved.jobs);
      this.projects.splice(0, this.projects.length, ...saved.projects);
      restore(this.leases, saved.leases);
      restore(this.claims, saved.claims);
      restore(this.results, saved.results);
      restore(this.followups, saved.followups);
      restore(this.blobs, saved.blobs);
      restore(this.uploads, saved.uploads);
      restore(this.donors, saved.donors);
      restore(this.events, saved.events);
      throw error;
    } finally {
      this.inTransaction = false;
      const projects = [...this.unannounced];
      this.unannounced = new Set();
      if (committed) for (const project of projects) this.announce(project);
    }
  }

  onEvents(listener: (project: KeyId) => void): void {
    this.listeners.push(listener);
  }

  private announce(project: KeyId): void {
    for (const listener of this.listeners) listener(project);
  }

  putJob(job: JobRecord): void {
    if (!this.projects.includes(job.project)) this.projects.push(job.project);
    this.jobs.set(key(job.project, job.job_id), structuredClone(job));
  }

  getJob(project: KeyId, jobId: string): JobRecord | null {
    const job = this.jobs.get(key(project, jobId));
    return job === undefined ? null : structuredClone(job);
  }

  listJobs(project: KeyId, states?: readonly JobState[]): JobRecord[] {
    return [...this.jobs.values()].filter((job) => job.project === project && (states === undefined || states.includes(job.state))).map((job) => structuredClone(job));
  }

  countJobs(project: KeyId, states?: readonly JobState[]): number {
    return [...this.jobs.values()].filter((job) => job.project === project && (states === undefined || states.includes(job.state))).length;
  }

  listProjects(): KeyId[] {
    const withJobs = new Set([...this.jobs.values()].map((job) => job.project));
    return this.projects.filter((project) => withJobs.has(project));
  }

  deleteJob(project: KeyId, jobId: string): void {
    this.jobs.delete(key(project, jobId));
    for (const [id, lease] of this.leases) if (lease.project === project && lease.job_id === jobId) this.leases.delete(id);
    this.deleteResults(project, jobId);
    for (const [id, followup] of this.followups) {
      if (followup.project === project && followup.job_id === jobId) this.followups.delete(id);
    }
    const list = this.events.get(project) ?? [];
    const latest = list.at(-1);
    this.events.set(project, list.filter((event) => event.job_id !== jobId || event === latest));
  }

  putLease(lease: LeaseRecord): void {
    this.leases.set(lease.lease_id, structuredClone(lease));
  }

  getLease(leaseId: string): LeaseRecord | null {
    const lease = this.leases.get(leaseId);
    return lease === undefined ? null : structuredClone(lease);
  }

  findLeaseByClaim(donor: KeyId, claimId: string): LeaseRecord | null {
    for (const lease of this.leases.values()) {
      if (lease.donor === donor && lease.claim_id === claimId) return structuredClone(lease);
    }
    return null;
  }

  listLeases(project: KeyId, jobId: string): LeaseRecord[] {
    return [...this.leases.values()]
      .filter((lease) => lease.project === project && lease.job_id === jobId)
      .map((lease) => structuredClone(lease));
  }

  putClaim(claim: ClaimRecord): ClaimRecord {
    const id = key(claim.donor, claim.claim_id);
    const existing = this.claims.get(id);
    if (existing !== undefined) return structuredClone(existing);
    this.claims.set(id, structuredClone(claim));
    return structuredClone(claim);
  }

  getClaim(donor: KeyId, claimId: string): ClaimRecord | null {
    const claim = this.claims.get(key(donor, claimId));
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

  listResults(project: KeyId, jobId: string): ResultRecord[] {
    return [...this.results.values()]
      .filter((result) => result.project === project && result.job_id === jobId)
      .map((result) => structuredClone(result));
  }

  deleteResults(project: KeyId, jobId: string): void {
    for (const [id, result] of this.results) {
      if (result.project === project && result.job_id === jobId) this.results.delete(id);
    }
  }

  putFollowup(followup: FollowupRecord): FollowupRecord {
    const id = key(followup.project, followup.job_id, String(followup.seq));
    const existing = this.followups.get(id);
    if (existing !== undefined) return structuredClone(existing);
    this.followups.set(id, structuredClone(followup));
    return structuredClone(followup);
  }

  listFollowups(project: KeyId, jobId: string): FollowupRecord[] {
    return [...this.followups.values()]
      .filter((followup) => followup.project === project && followup.job_id === jobId)
      .sort((a, b) => a.seq - b.seq)
      .map((followup) => structuredClone(followup));
  }

  newBlob(project: KeyId): BlobWriter {
    const pieces: Uint8Array[] = [];
    return {
      write: (bytes) => void pieces.push(new Uint8Array(bytes)),
      finish: (sha256) => this.putBlob(project, sha256, joined({ size: 0, read: () => pieces })),
      drop: () => void pieces.splice(0),
    };
  }

  openBlob(project: KeyId, sha256: string): Pieces | null {
    const bytes = this.blobs.get(key(project, sha256));
    return bytes === undefined ? null : { size: bytes.length, read: () => piecesOf(bytes) };
  }

  putBlob(project: KeyId, sha256: string, bytes: Uint8Array): void {
    if (sha256Hex(bytes) !== sha256) {
      throw new NectaryError('hash_mismatch', 'blob bytes do not match their SHA-256', {
        details: { sha256 },
      });
    }
    const id = key(project, sha256);
    if (!this.blobs.has(id)) this.blobs.set(id, new Uint8Array(bytes));
  }

  getBlob(project: KeyId, sha256: string): Uint8Array | null {
    const bytes = this.blobs.get(key(project, sha256));
    return bytes === undefined ? null : new Uint8Array(bytes);
  }

  deleteBlob(project: KeyId, sha256: string): void {
    this.blobs.delete(key(project, sha256));
    this.uploads.delete(key(project, sha256));
  }

  putUpload(project: KeyId, sha256: string, donor: KeyId): void {
    this.uploads.set(key(project, sha256), { project, sha256, donor });
  }

  settleBlobs(project: KeyId, sha256s: string[]): void {
    for (const sha256 of sha256s) this.uploads.delete(key(project, sha256));
  }

  listUploads(project: KeyId, donor?: KeyId): Array<{ sha256: string; size: number }> {
    return [...this.uploads.values()]
      .filter((upload) => upload.project === project && (donor === undefined || upload.donor === donor))
      .map(({ sha256 }) => ({ sha256, size: this.blobs.get(key(project, sha256))?.length ?? 0 }));
  }

  blobBytes(project: KeyId): number {
    let total = 0;
    for (const [id, bytes] of this.blobs) if (id.startsWith(key(project, ''))) total += bytes.length;
    return total;
  }

  allBlobBytes(): number {
    let total = 0;
    for (const bytes of this.blobs.values()) total += bytes.length;
    return total;
  }

  listBlobs(): Array<{ project: KeyId; sha256: string }> {
    // A SHA-256 is 64 characters, whatever comes before it.
    return [...this.blobs.keys()].map((id) => ({ project: id.slice(0, -64 - (key('', '').length)), sha256: id.slice(-64) }));
  }

  putDonor(donor: DonorRecord): void {
    this.donors.set(donor.donor, structuredClone(donor));
  }

  getDonor(donor: KeyId): DonorRecord | null {
    const record = this.donors.get(donor);
    return record === undefined ? null : structuredClone(record);
  }

  listDonors(): DonorRecord[] {
    return [...this.donors.values()].map((record) => structuredClone(record));
  }

  appendEvent(project: KeyId, event: NewEvent): NodeEvent {
    const list = this.events.get(project) ?? [];
    const stored = { ...structuredClone(event), cursor: (list.at(-1)?.cursor ?? 0) + 1 } as NodeEvent;
    list.push(stored);
    this.events.set(project, list);
    if (this.inTransaction) this.unannounced.add(project);
    else this.announce(project);
    return structuredClone(stored);
  }

  listEvents(project: KeyId, afterCursor: number): NodeEvent[] {
    return (this.events.get(project) ?? [])
      .filter((event) => event.cursor > afterCursor)
      .map((event) => structuredClone(event));
  }
}
