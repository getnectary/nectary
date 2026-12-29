// For tests: what a sealed message says, read with the queen's keys, and a sealed result made
// as a worker that holds the job key would make it. A test may look where the node cannot.

import { open, type Envelope, type Job, type KeyPair } from '../protocol/index.ts';
import { openJob, openResult, openStored, type ClearResult } from '../bridge/index.ts';
import type { Store } from '../node/index.ts';
import { signResult, type AnyResultDraft } from '../worker/index.ts';
import type { TestKey } from './fixtures.ts';
import { SeededRandom } from './seeded-random.ts';

/** The job an envelope carries, in clear. */
export function clearJob(envelope: unknown, queen: TestKey): Job {
  return openJob(envelope, queen.secrets).job;
}

/** The result an envelope carries, in clear. Throws as the bridge would. */
export function clearResult(envelope: unknown, queen: TestKey): ClearResult {
  return opened(envelope, queen).payload;
}

/** A file of a result as the queen would get it from what the node keeps, or null when it is not there or does not open. */
export function clearFile(store: Store, envelope: unknown, queen: TestKey, name: string): Uint8Array | null {
  const ref = opened(envelope, queen).refs.get(name);
  const stored = ref === undefined ? null : store.getBlob(queen.id, ref.stored);
  return ref === undefined || stored === null ? null : openStored(ref, stored);
}

function opened(envelope: unknown, queen: TestKey) {
  const first = open(envelope);
  if (first.kind !== 'sealed_result') throw new Error(`not a result: ${first.kind}`);
  return openResult(envelope, queen.secrets.jobKey(first.payload.job_id));
}

/**
 * The same result with `change` applied, sealed and signed again by `signer`: what a worker that
 * can open the job could send.
 */
export function resignResult(
  envelope: Envelope,
  queen: TestKey,
  signer: KeyPair,
  change: (result: ClearResult) => AnyResultDraft,
  seed = 99,
): Envelope {
  const { payload, refs, followup_sha256 } = opened(envelope, queen);
  const draft = change(payload);
  const sealing = { jobKey: queen.secrets.jobKey(payload.job_id), followup: followup_sha256, files: refs, tail: null };
  return signResult(draft, sealing, signer, new SeededRandom(seed));
}
