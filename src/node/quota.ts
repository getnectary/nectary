// What one project may take of the node: without it, one admitted key could fill the disk for all.

import { NectaryError, type KeyId } from '../protocol/index.ts';
import type { Store } from './store.ts';

export interface QuotaOptions {
  /** Jobs of one project waiting or running at once. */
  maxOpenJobs: number;
  /** Bytes of inputs and results kept for one project. */
  maxProjectBytes: number;
}

export const DEFAULT_MAX_OPEN_JOBS = 1_000;
export const DEFAULT_MAX_PROJECT_BYTES = 10 * 1024 ** 3;

/** A project's own upload. What donors stored and no result names yet does not count against it. */
export function putProjectBlob(store: Store, limit: number, project: KeyId, sha256: string, bytes: Uint8Array): void {
  const uploads = store.listUploads(project);
  const fresh = store.getBlob(project, sha256) === null || uploads.some((upload) => upload.sha256 === sha256);
  const used = store.blobBytes(project) - sum(uploads);
  if (fresh && used + bytes.length > limit) {
    throw new NectaryError('quota_exceeded', `the project keeps ${used} bytes on this node and may keep ${limit}: close jobs that are done with`, {
      details: { limit, used },
    });
  }
  store.transaction(() => {
    store.putBlob(project, sha256, bytes);
    store.settleBlobs(project, [sha256]);
  });
}

/**
 * A donor's upload, ahead of the result that names it. `allowance`: what the jobs it is working on may
 * bring back together. `ceiling`: the most the project may take of the node, results included.
 */
export function putDonorBlob(store: Store, allowance: number, ceiling: number, project: KeyId, donor: KeyId, sha256: string, bytes: Uint8Array): void {
  if (store.getBlob(project, sha256) !== null) {
    // Already there: only checked, and whoever it counts against stays.
    store.putBlob(project, sha256, bytes);
    return;
  }
  const waiting = sum(store.listUploads(project, donor));
  if (waiting + bytes.length > allowance) {
    throw new NectaryError('quota_exceeded', `this donor has ${waiting} bytes here that no result names, and its jobs may bring back ${allowance}`, {
      details: { limit: allowance, used: waiting },
    });
  }
  const used = store.blobBytes(project);
  if (used + bytes.length > ceiling) {
    throw new NectaryError('quota_exceeded', `the project and its results take ${used} bytes on this node, of ${ceiling} at most`, {
      details: { limit: ceiling, used },
    });
  }
  store.transaction(() => {
    store.putBlob(project, sha256, bytes);
    store.putUpload(project, sha256, donor);
  });
}

function sum(uploads: Array<{ size: number }>): number {
  return uploads.reduce((total, upload) => total + upload.size, 0);
}
