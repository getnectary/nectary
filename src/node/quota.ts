// What one project may take of the node: without it, one admitted key could fill the disk for all.

import { NectaryError, type KeyId } from '../protocol/index.ts';
import { piecesOf, type Body } from './blob.ts';
import type { Store } from './store.ts';

export interface QuotaOptions {
  /** Jobs of one project waiting or running at once. */
  maxOpenJobs: number;
  /** Bytes of inputs and results kept for one project. */
  maxProjectBytes: number;
}

export const DEFAULT_MAX_OPEN_JOBS = 1_000;
export const DEFAULT_MAX_PROJECT_BYTES = 10 * 1024 ** 3;

/** Bytes of uploads still coming, by project: several at once must not pass a limit together. */
const coming = new WeakMap<Store, Map<KeyId, number>>();

/** One upload, checked against its limits as it comes and stored whole or not at all. */
export class BlobIntake {
  private readonly store: Store;
  private readonly project: KeyId;
  private readonly sha256: string;
  /** Throws when the project may not keep this many bytes more. */
  private readonly mustFit: (bytes: number, others: number) => void;
  private readonly stored: () => void;
  private readonly writer;
  private size = 0;
  private over = false;

  constructor(store: Store, project: KeyId, sha256: string, mustFit: (bytes: number, others: number) => void, stored: () => void) {
    this.store = store;
    this.project = project;
    this.sha256 = sha256;
    this.mustFit = mustFit;
    this.stored = stored;
    this.writer = store.newBlob(project);
  }

  write(bytes: Uint8Array): void {
    this.mustFit(this.size + bytes.length, this.count(0) - this.size);
    this.count(bytes.length);
    this.size += bytes.length;
    this.writer.write(bytes);
  }

  /** Throws `hash_mismatch` when the bytes are not those of its name. */
  finish(): void {
    try {
      this.store.transaction(() => {
        // Asked again: more was stored while this one was on its way.
        this.mustFit(this.size, this.count(0) - this.size);
        this.writer.finish(this.sha256);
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
    this.count(-this.size);
    this.writer.drop();
  }

  private count(more: number): number {
    const all = coming.get(this.store) ?? new Map<KeyId, number>();
    coming.set(this.store, all);
    const now = (all.get(this.project) ?? 0) + more;
    if (now > 0) all.set(this.project, now);
    else all.delete(this.project);
    return now;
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

/** A project's own upload. What donors stored and no result names yet does not count against it. */
export function projectIntake(store: Store, limit: number, project: KeyId, sha256: string): BlobIntake {
  const mustFit = (bytes: number, others: number): void => {
    const uploads = store.listUploads(project);
    const fresh = store.openBlob(project, sha256) === null || uploads.some((upload) => upload.sha256 === sha256);
    const used = store.blobBytes(project) - sum(uploads);
    if (!fresh || used + others + bytes <= limit) return;
    throw new NectaryError('quota_exceeded', `the project keeps ${used} bytes on this node and may keep ${limit}: close jobs that are done with`, {
      details: { limit, used },
    });
  };
  return new BlobIntake(store, project, sha256, mustFit, () => store.settleBlobs(project, [sha256]));
}

/**
 * A donor's upload, ahead of the result that names it. `allowance`: what the jobs it is working on may
 * bring back together. `ceiling`: the most the project may take of the node, results included.
 */
export function donorIntake(store: Store, allowance: number, ceiling: number, project: KeyId, donor: KeyId, sha256: string): BlobIntake {
  // Already there: only checked, and whoever it counts against stays.
  const known = (): boolean => store.openBlob(project, sha256) !== null;
  let counts = true;
  const mustFit = (bytes: number, others: number): void => {
    counts = !known();
    if (!counts) return;
    const waiting = sum(store.listUploads(project, donor));
    if (waiting + bytes > allowance) {
      throw new NectaryError('quota_exceeded', `this donor has ${waiting} bytes here that no result names, and its jobs may bring back ${allowance}`, {
        details: { limit: allowance, used: waiting },
      });
    }
    const used = store.blobBytes(project);
    if (used + others + bytes > ceiling) {
      throw new NectaryError('quota_exceeded', `the project and its results take ${used} bytes on this node, of ${ceiling} at most`, {
        details: { limit: ceiling, used },
      });
    }
  };
  return new BlobIntake(store, project, sha256, mustFit, () => {
    if (counts) store.putUpload(project, sha256, donor);
  });
}

function sum(uploads: Array<{ size: number }>): number {
  return uploads.reduce((total, upload) => total + upload.size, 0);
}
