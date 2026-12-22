// For tests: what a sealed message says, read with the project's keys, and a sealed result made
// as a donor that holds the job key would make it. A test may look where the node cannot.

import { open, type Envelope, type Job, type KeyPair } from '../protocol/index.ts';
import { openJob, openResult, openStored, type ClearResult } from '../bridge/index.ts';
import type { Store } from '../node/index.ts';
import { signResult, type AnyResultDraft } from '../donor/index.ts';
import type { TestKey } from './fixtures.ts';
import { SeededRandom } from './seeded-random.ts';

/** The job an envelope carries, in clear, whether it was sealed or not. */
export function clearJob(envelope: unknown, project: TestKey): Job {
  return openJob(envelope, project.secrets).job;
}

/** The result an envelope carries, in clear, whether it was sealed or not. Throws as the bridge would. */
export function clearResult(envelope: unknown, project: TestKey): ClearResult {
  return opened(envelope, project).payload;
}

/** A file of a result as the project would get it from what the node keeps, or null when it is not there or does not open. */
export function clearFile(store: Store, envelope: unknown, project: TestKey, name: string): Uint8Array | null {
  const ref = opened(envelope, project).refs.get(name);
  const stored = ref === undefined ? null : store.getBlob(project.id, ref.stored);
  return ref === undefined || stored === null ? null : openStored(ref, stored);
}

function opened(envelope: unknown, project: TestKey) {
  const first = open(envelope);
  if (first.kind !== 'result' && first.kind !== 'sealed_result') throw new Error(`not a result: ${first.kind}`);
  return openResult(envelope, project.secrets.jobKey(first.payload.job_id), first.kind === 'result');
}

/**
 * The same result with `change` applied, sealed and signed again by `signer`: what a donor that
 * can open the job could send. A clear result stays clear.
 */
export function resignResult(
  envelope: Envelope,
  project: TestKey,
  signer: KeyPair,
  change: (result: ClearResult) => AnyResultDraft,
  seed = 99,
): Envelope {
  const first = open(envelope);
  const { payload, refs, followup_sha256 } = opened(envelope, project);
  const draft = change(payload);
  const sealing =
    first.kind === 'result' ? null : { jobKey: project.secrets.jobKey(payload.job_id), followup: followup_sha256, files: refs, tail: null };
  return signResult(draft, sealing, signer, new SeededRandom(seed));
}
