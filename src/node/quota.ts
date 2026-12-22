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

/** Stores a blob unless it takes the project over `limit`. One already there takes no more room. */
export function putBlobWithin(store: Store, limit: number, project: KeyId, sha256: string, bytes: Uint8Array): void {
  const used = store.blobBytes(project);
  if (used + bytes.length > limit && store.getBlob(project, sha256) === null) {
    throw new NectaryError('quota_exceeded', `the project keeps ${used} bytes on this node and may keep ${limit}: close jobs that are done with`, {
      details: { limit, used },
    });
  }
  store.putBlob(project, sha256, bytes);
}
