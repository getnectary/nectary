// Ready-made valid messages for tests. Start from these and change only what the test is about.

import {
  donorBoxFromSeed,
  keyPairFromSeed,
  projectSecretsFromSeed,
  sha256Hex,
  toHex,
  utf8,
  type JobDraft,
  type KeyId,
  type DonorBox,
  type KeyPair,
  type ProjectSecrets,
  type ResultDraft,
} from '../protocol/index.ts';
import type { Random } from '../ports.ts';

export const T0 = 1_700_000_000_000;

const notesBytes = utf8('Notes to sum up.\n');

/** The blob input `agentJob` names. A node refuses the job until these bytes are uploaded. */
export const NOTES = { bytes: notesBytes, sha256: sha256Hex(notesBytes), size: notesBytes.length, path: 'notes.md' } as const;

/** Uploads `NOTES` for the project, as a queen does before it submits a job naming it. */
export function uploadNotes(store: { putBlob(project: KeyId, sha256: string, bytes: Uint8Array): void }, project: KeyId): void {
  store.putBlob(project, NOTES.sha256, NOTES.bytes);
}

/** A key for a test, with what the same seed seals and opens: a test key may play project or donor. */
export interface TestKey extends KeyPair {
  secrets: ProjectSecrets;
  box: DonorBox;
}

export function newKeyPair(random: Random): TestKey {
  const seed = random.bytes(32);
  const key = keyPairFromSeed(seed);
  return { id: key.id, sign: key.sign, secrets: projectSecretsFromSeed(seed), box: donorBoxFromSeed(seed) };
}

export function newJobId(random: Random): string {
  return toHex(random.bytes(16));
}

export function agentJob(project: KeyPair, random: Random, overrides: Partial<JobDraft> = {}): JobDraft {
  return {
    job_id: newJobId(random),
    project: project.id,
    created_at_ms: T0,
    expires_at_ms: T0 + 3_600_000,
    run: { kind: 'agent', instructions: 'Summarise notes.md into out/summary.md', adapters: ['fake'] },
    inputs: [{ kind: 'blob', sha256: NOTES.sha256, size: NOTES.size, path: NOTES.path }],
    ...overrides,
  };
}

export function commandJob(project: KeyPair, random: Random, overrides: Partial<JobDraft> = {}): JobDraft {
  return {
    job_id: newJobId(random),
    project: project.id,
    created_at_ms: T0,
    expires_at_ms: T0 + 3_600_000,
    run: { kind: 'command', argv: ['make', 'shaders'] },
    ...overrides,
  };
}

export function doneResult(
  donor: KeyPair,
  job: { job_id: string; sha256: string },
  overrides: Partial<ResultDraft> = {},
): ResultDraft {
  return {
    job_id: job.job_id,
    job_sha256: job.sha256,
    seq: 0,
    donor: donor.id,
    status: 'done',
    message: 'done',
    files: [{ name: 'summary.md', size: 5, sha256: 'b'.repeat(64) }],
    started_at_ms: T0 + 1_000,
    finished_at_ms: T0 + 2_000,
    ...overrides,
  };
}
