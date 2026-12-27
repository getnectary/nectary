// What one project may take of the node: without it, one admitted key could fill the disk for all.

import { createHash, type Hash } from 'node:crypto';
import { NectaryError, type KeyId } from '../protocol/index.ts';
import { piecesOf, type Body } from './blob.ts';
import type { BlobWriter, Store } from './store.ts';

export interface QuotaOptions {
  /** Jobs of one project waiting or running at once. */
  maxOpenJobs: number;
  /** Bytes of inputs and results kept for one project. */
  maxProjectBytes: number;
  /**
   * Jobs of one project the node keeps, finished and closed ones too, until it deletes them. A job is up to
   * 256 KiB that no other limit counts: without this, one sent and cancelled over and over fills the disk.
   */
  maxKeptJobs: number;
  /** Bytes of inputs and results kept for all the projects together: the disk the node was given. */
  maxNodeBytes: number;
}

export const DEFAULT_MAX_OPEN_JOBS = 1_000;
export const DEFAULT_MAX_KEPT_JOBS = 10_000;
export const DEFAULT_MAX_PROJECT_BYTES = 10 * 1024 ** 3;

/** Of the node's room, what inputs leave free: a job whose result finds none was run for nothing. */
const FOR_RESULTS = 1 / 4;

/** Bytes of uploads still coming, by project and by who sends them: several at once must not pass a limit together. */
const coming = new WeakMap<Store, Map<KeyId, Map<string, number>>>();

/** Who sends an upload, for the count: the project itself, or one of its donors. */
const ITSELF = 'project';

/** What else is on its way for the same project while an upload is checked. */
export interface Others {
  /** From the same sender. */
  own: number;
  /** From the project and all its donors. */
  all: number;
  /** For any project of the node. */
  node: number;
}

/**
 * One upload, checked against its limits as it comes and stored whole or not at all.
 *
 * Of a blob the node already has, nothing is written and nothing counts: its bytes are only checked
 * against its name, and never more of them read than the blob has. Otherwise whoever knows the name
 * of a stored blob could send any amount under it, past every limit.
 */
export class BlobIntake {
  private readonly store: Store;
  private readonly project: KeyId;
  private readonly sender: string;
  private readonly sha256: string;
  /** Throws when the project may not keep this many bytes more. */
  private readonly mustFit: (bytes: number, others: Others) => void;
  private readonly stored: () => void;
  /** Null for a blob that was there when this upload began: it is only checked. */
  private readonly writer: BlobWriter | null;
  private readonly check: Hash | null;
  private size = 0;
  private over = false;

  constructor(store: Store, project: KeyId, sender: string, sha256: string, mustFit: (bytes: number, others: Others) => void, stored: () => void) {
    this.store = store;
    this.project = project;
    this.sender = sender;
    this.sha256 = sha256;
    this.mustFit = mustFit;
    this.stored = stored;
    const there = store.openBlob(project, sha256) !== null;
    this.writer = there ? null : store.newBlob(project);
    this.check = there ? createHash('sha256') : null;
  }

  write(bytes: Uint8Array): void {
    // Also for one stored while this came: from then on it is a repeat, and a repeat is never longer.
    const there = this.store.openBlob(this.project, this.sha256);
    if (there !== null && this.size + bytes.length > there.size) throw this.mismatch();
    if (this.writer === null) {
      this.size += bytes.length;
      this.check!.update(bytes);
      return;
    }
    this.mustFit(this.size + bytes.length, this.others());
    this.count(bytes.length);
    this.size += bytes.length;
    this.writer.write(bytes);
  }

  /** Throws `hash_mismatch` when the bytes are not those of its name. */
  finish(): void {
    try {
      if (this.check !== null && this.check.digest('hex') !== this.sha256) throw this.mismatch();
      this.store.transaction(() => {
        if (this.writer === null) {
          // Deleted while it was checked (its job was closed): the sender believes it is here, and must send it again.
          if (this.store.openBlob(this.project, this.sha256) === null) {
            throw new NectaryError('unavailable', 'the blob was removed while it was sent: send it again', { details: { sha256: this.sha256 } });
          }
        }
        // Asked again: more was stored while this one was on its way.
        this.mustFit(this.size, this.others());
        this.writer?.finish(this.sha256);
        this.stored();
      });
    } finally {
      this.drop();
    }
  }

  /** Nothing of an upload that did not finish is kept. */
  drop(): void {
    if (this.over) return;
    this.over = true;
    if (this.writer === null) return;
    this.count(-this.size);
    this.writer.drop();
  }

  private mismatch(): NectaryError {
    return new NectaryError('hash_mismatch', 'blob bytes do not match their SHA-256', { details: { sha256: this.sha256 } });
  }

  /** What is on its way for the project beside this upload. */
  private others(): Others {
    const senders = coming.get(this.store)?.get(this.project);
    let all = 0;
    for (const bytes of senders?.values() ?? []) all += bytes;
    let node = 0;
    for (const project of coming.get(this.store)?.values() ?? []) for (const bytes of project.values()) node += bytes;
    const mine = this.writer === null ? 0 : this.size;
    return { own: (senders?.get(this.sender) ?? 0) - mine, all: all - mine, node: node - mine };
  }

  private count(more: number): void {
    const projects = coming.get(this.store) ?? new Map<KeyId, Map<string, number>>();
    coming.set(this.store, projects);
    const senders = projects.get(this.project) ?? new Map<string, number>();
    projects.set(this.project, senders);
    const now = (senders.get(this.sender) ?? 0) + more;
    if (now > 0) senders.set(this.sender, now);
    else senders.delete(this.sender);
    if (senders.size === 0) projects.delete(this.project);
  }
}

export function takeIn(intake: BlobIntake, body: Body): void {
  try {
    for (const piece of piecesOf(body)) intake.write(piece);
    intake.finish();
  } finally {
    intake.drop();
  }
}

/** What a project keeps on the node, as its limit counts it: without what donors sent and no result names yet. */
export function projectBytes(store: Store, project: KeyId): number {
  return store.blobBytes(project) - sum(store.listUploads(project));
}

/** Says nothing of how much the other projects keep: that is between them and the node. */
function mustFitNode(store: Store, limit: number, bytes: number): void {
  if (limit === Infinity || store.allBlobBytes() + bytes <= limit) return;
  throw new NectaryError('quota_exceeded', 'this node has no room left: close jobs that are done with, or ask whoever runs it for more');
}

/**
 * A project's own upload. What donors stored and no result names yet does not count against it, and
 * neither does what they are sending: a donor must not be able to keep a project from its own space.
 */
export function projectIntake(store: Store, limit: number, nodeLimit: number, project: KeyId, sha256: string): BlobIntake {
  const mustFit = (bytes: number, others: Others): void => {
    const uploads = store.listUploads(project);
    const there = store.openBlob(project, sha256) !== null;
    if (!there) mustFitNode(store, nodeLimit * (1 - FOR_RESULTS), others.node + bytes);
    const fresh = !there || uploads.some((upload) => upload.sha256 === sha256);
    const used = store.blobBytes(project) - sum(uploads);
    if (!fresh || used + others.own + bytes <= limit) return;
    throw new NectaryError('quota_exceeded', `the queen keeps ${used} bytes on this node and may keep ${limit}: close jobs that are done with`, {
      details: { limit, used },
    });
  };
  return new BlobIntake(store, project, ITSELF, sha256, mustFit, () => store.settleBlobs(project, [sha256]));
}

/**
 * A donor's upload, ahead of the result that names it. `allowance`: what the jobs it is working on may
 * bring back together, counting what it is sending at this moment. `ceiling`: the most the project may
 * take of the node, results included.
 */
export function donorIntake(store: Store, allowance: number, ceiling: number, nodeLimit: number, project: KeyId, donor: KeyId, sha256: string): BlobIntake {
  // Already there: only checked, and whoever it counts against stays.
  const known = (): boolean => store.openBlob(project, sha256) !== null;
  let counts = true;
  const mustFit = (bytes: number, others: Others): void => {
    counts = !known();
    if (!counts) return;
    const waiting = sum(store.listUploads(project, donor));
    if (waiting + others.own + bytes > allowance) {
      throw new NectaryError('quota_exceeded', `this worker has ${waiting} bytes here that no result names, and its jobs may bring back ${allowance}`, {
        details: { limit: allowance, used: waiting },
      });
    }
    const used = store.blobBytes(project);
    if (used + others.all + bytes > ceiling) {
      throw new NectaryError('quota_exceeded', `the queen's files and results take ${used} bytes on this node, of ${ceiling} at most`, {
        details: { limit: ceiling, used },
      });
    }
    mustFitNode(store, nodeLimit, others.node + bytes);
  };
  return new BlobIntake(store, project, donor, sha256, mustFit, () => {
    if (counts) store.putUpload(project, sha256, donor);
  });
}

function sum(uploads: Array<{ size: number }>): number {
  return uploads.reduce((total, upload) => total + upload.size, 0);
}
