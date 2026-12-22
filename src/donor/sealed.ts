// The donor's side of sealing: a sealed job is opened as it comes in and its result is sealed as
// it goes out, so the rest of the donor works on a job and a result in clear, as it always did.
// Nothing here is shown to the node: what leaves is sealed for the project.

import { createHash } from 'node:crypto';
import {
  BlobOpener,
  BlobSealer,
  JobSchema,
  NectaryError,
  PART,
  fromBase64Url,
  jobSecretProblem,
  open,
  openSecret,
  seal,
  sealPart,
  sealSecret,
  sealedBlobSize,
  toBase64Url,
  utf8,
  type DonorBox,
  type Envelope,
  type Followup,
  type Job,
  type KeyId,
  type KeyPair,
  type Reason,
  type ResultDraft,
  type ResultStatus,
  type SealedJob,
  type SealedReason,
  type SealedResultDraft,
} from '../protocol/index.ts';
import type { Random } from '../ports.ts';
import { arriving, type Arriving } from '../node/index.ts';

/** Where a sealed blob is and what opens it. */
interface BlobRef {
  stored: string;
  key: string;
}

/** What the donor keeps of a sealed job while it has it. */
export interface Sealing {
  /** Null when this donor could not open the job: it can say so and nothing more. */
  jobKey: Uint8Array | null;
  /** SHA-256 of the follow-up the work is answering; a result with seq 1 or more names it. */
  followup: string | null;
  /** The sealed blob of each file of `out/` collected last, by name. */
  files: Map<string, BlobRef>;
  /** The output last sealed, kept so that the same lines go out as the same bytes. */
  tail: { clear: string; sealed: string } | null;
}

export interface TakenJob {
  /** The job in clear. Of one that could not be opened, only what its clear part says. */
  job: Job;
  /** SHA-256 of the payload as it was signed. */
  sha256: string;
  /** Null for a job that was not sealed. */
  sealing: Sealing | null;
  /** Why a sealed job could not be opened here, else null. */
  unreadable: string | null;
}

/**
 * The blobs of sealed jobs' inputs, by project and clear hash. The donor notes them as it opens a
 * job; whatever fetches inputs asks through `source`, and gets the clear bytes of a blob it names
 * by its clear hash. So a cache of inputs holds them opened, and is cloned from as before.
 */
export class SealedInputs {
  private readonly refs = new Map<string, BlobRef>();

  note(project: KeyId, clearSha256: string, ref: BlobRef): void {
    this.refs.set(`${project}\n${clearSha256}`, ref);
  }

  /**
   * `fetch` gets a blob from the node by the hash it is stored under. What comes out is clear and
   * comes as it is opened: `hash_mismatch` may be thrown at its end, and then none of it is any good.
   */
  source(fetch: (project: KeyId, sha256: string) => Promise<Arriving>): (project: KeyId, sha256: string) => Promise<Arriving> {
    return async (project, sha256) => {
      const ref = this.refs.get(`${project}\n${sha256}`);
      if (ref === undefined) return fetch(project, sha256);
      return opened(await fetch(project, ref.stored), ref, sha256);
    };
  }
}

async function* opened(from: Arriving, ref: BlobRef, sha256: string): AsyncGenerator<Uint8Array> {
  const wrong = () => new NectaryError('hash_mismatch', `the node's copy of input ${sha256} is not what the project sealed`, { details: { sha256 } });
  const key = fromBase64Url(ref.key);
  if (key === null) throw wrong();
  const opener = new BlobOpener(key);
  const hash = createHash('sha256');
  for await (const chunk of arriving(from)) {
    hash.update(chunk);
    const clear = opener.update(chunk);
    if (clear === null) throw wrong();
    if (clear.length > 0) yield clear;
  }
  const last = opener.final();
  if (last === null || hash.digest('hex') !== ref.stored) throw wrong();
  if (last.length > 0) yield last;
}

const UNREADABLE = '(sealed: this donor could not open it)';

/** What a job says in clear, as a job the rest of the donor can name and refuse. */
function clearOnly(job: SealedJob): Job {
  const run = job.run.kind === 'agent' ? { kind: 'agent' as const, instructions: UNREADABLE, adapters: job.run.adapters } : { kind: 'command' as const, argv: [UNREADABLE] };
  const { job_id, project, created_at_ms, expires_at_ms, needs, donors, attempts } = job;
  return { job_id, project, created_at_ms, expires_at_ms, run, inputs: [], needs, donors, attempts };
}

/**
 * Checks a job envelope and opens it if it is sealed. Throws as `open` does when the envelope is
 * not a job the project signed. A sealed job this donor has no key for, or whose sealed part is
 * not what its clear part says, comes back `unreadable`: there is a project to answer.
 */
export function takeJob(envelope: unknown, box: DonorBox | null, inputs: SealedInputs): TakenJob {
  const opened = open(envelope);
  if (opened.kind === 'job') return { job: opened.payload, sha256: opened.sha256, sealing: null, unreadable: null };
  if (opened.kind !== 'sealed_job') throw new NectaryError('bad_request', `expected a job envelope, got ${opened.kind}`);
  const sealed = opened.payload;
  const sealing: Sealing = { jobKey: null, followup: null, files: new Map(), tail: null };
  const unreadable = (why: string): TakenJob => ({ job: clearOnly(sealed), sha256: opened.sha256, sealing, unreadable: why });

  const wrap = sealed.keys.find((entry) => entry.donor === box?.id);
  if (box === null || wrap === undefined) return unreadable('the job is not sealed for this donor');
  const jobKey = box.unwrap(wrap, { job_id: sealed.job_id, project: sealed.project });
  if (jobKey === null) return unreadable('the key the job brings for this donor does not open');
  let secret;
  try {
    secret = openSecret('job', sealed.sealed, jobKey, PART.job(sealed.job_id));
  } catch (thrown) {
    return unreadable(thrown instanceof Error ? thrown.message : String(thrown));
  }
  const problem = jobSecretProblem(sealed, secret);
  if (problem !== null) return unreadable(problem);

  const { job_id, project, created_at_ms, expires_at_ms, needs, donors, attempts } = sealed;
  const run =
    secret.run.kind === 'agent' && sealed.run.kind === 'agent'
      ? { kind: 'agent' as const, instructions: secret.run.instructions, adapters: sealed.run.adapters, ...(secret.run.model === undefined ? {} : { model: secret.run.model }) }
      : secret.run.kind === 'command'
        ? { kind: 'command' as const, argv: secret.run.argv }
        : null;
  if (run === null) return unreadable('the sealed part is of another kind of job');
  const clear = JobSchema.safeParse({
    job_id,
    project,
    created_at_ms,
    expires_at_ms,
    run,
    inputs: secret.inputs.map((input) => (input.kind === 'blob' || input.kind === 'archive' ? { kind: input.kind, sha256: input.sha256, size: input.size, path: input.path } : input)),
    needs,
    donors,
    attempts,
  });
  if (!clear.success) return unreadable('the sealed part does not make a valid job');
  for (const input of secret.inputs) if (input.kind === 'blob' || input.kind === 'archive') inputs.note(project, input.sha256, { stored: input.stored, key: input.key });
  sealing.jobKey = jobKey;
  return { job: clear.data, sha256: opened.sha256, sealing, unreadable: null };
}

/**
 * A follow-up of the job, in clear, with the hash of what was signed. Null when it is not one, is
 * of the other kind than the job (a sealed job takes only sealed follow-ups), or does not open.
 * The caller has checked the signer and the job id.
 */
export function takeFollowup(envelope: Envelope, sealing: Sealing | null): Followup | null {
  let opened;
  try {
    opened = open(envelope);
  } catch {
    return null;
  }
  if (opened.kind === 'followup') return sealing === null ? opened.payload : null;
  if (opened.kind !== 'sealed_followup' || sealing === null || sealing.jobKey === null) return null;
  const { job_id, project, seq, prev_result, expires_at_ms, sealed } = opened.payload;
  try {
    const { instructions } = openSecret('followup', sealed, sealing.jobKey, PART.followup(job_id, seq));
    return { job_id, project, seq, prev_result, instructions, expires_at_ms };
  } catch {
    return null;
  }
}

/** A file of `out/` sealed as it is read, under a key of its own: 32 new bytes. */
export function* sealOutFile(clear: Iterable<Uint8Array>, key: Uint8Array): Generator<Uint8Array> {
  const sealer = new BlobSealer(key);
  for (const piece of clear) yield sealer.update(piece);
  yield sealer.final();
}

/** A result's reason, with the one only a sealed job can have. */
export type AnyReason = Reason | SealedReason;
export type AnyResultDraft = Omit<ResultDraft, 'reason'> & { reason?: AnyReason };

/**
 * Signs a result as its job asks: clear for a clear job; for a sealed one, the message, the file
 * names, the refs and what the work says of itself go in the sealed part. Throws as `seal` does.
 */
export function signResult(draft: AnyResultDraft, sealing: Sealing | null, key: KeyPair, random: Random): Envelope {
  if (sealing === null) return seal('result', draft as ResultDraft, key);
  const { job_id, job_sha256, seq, donor, status, reason, exit_code, sandbox, platform, timings, started_at_ms, finished_at_ms } = draft;
  const clear: SealedResultDraft = { job_id, job_sha256, seq, donor, status, started_at_ms, finished_at_ms };
  if (reason !== undefined) clear.reason = reason;
  if (exit_code !== undefined) clear.exit_code = exit_code;
  if (sandbox !== undefined) clear.sandbox = sandbox;
  if (platform !== undefined) clear.platform = platform;
  if (timings !== undefined) clear.timings = timings;
  if (seq > 0) {
    if (sealing.followup === null) throw new NectaryError('internal', 'a result for a follow-up this donor never got');
    clear.followup_sha256 = sealing.followup;
  }
  if (sealing.jobKey !== null) {
    const files = (draft.files ?? []).map((file) => {
      const ref = sealing.files.get(file.name);
      if (ref === undefined) throw new NectaryError('internal', `out/${file.name} was never sealed`);
      return { ...file, ...ref };
    });
    clear.blobs = [...new Map(files.map((file) => [file.stored, { sha256: file.stored, size: sealedBlobSize(file.size) }])).values()];
    const secret = { message: draft.message ?? '', files, refs: draft.refs ?? [], claimed: draft.claimed ?? {} };
    clear.sealed = sealSecret('result', secret, sealing.jobKey, PART.result(job_id, seq, donor), random.bytes(12));
  }
  return seal('sealed_result', clear, key);
}

/** What the donor reads back of a result it signed, clear or sealed. */
export interface ResultInfo {
  sha256: string;
  key: KeyId;
  status: ResultStatus;
  reason?: AnyReason;
  seq: number;
  hasFiles: boolean;
}

export function resultInfo(envelope: unknown): ResultInfo {
  const opened = open(envelope);
  if (opened.kind !== 'result' && opened.kind !== 'sealed_result') {
    throw new NectaryError('bad_request', `expected a result envelope, got ${opened.kind}`);
  }
  const { status, reason, seq } = opened.payload;
  const hasFiles = opened.kind === 'result' ? opened.payload.files.length > 0 : opened.payload.blobs.length > 0;
  return { sha256: opened.sha256, key: opened.key, status, seq, hasFiles, ...(reason === undefined ? {} : { reason }) };
}

/** Most characters of a sealed tail a heartbeat carries. */
const MAX_SEALED_TAIL_CHARS = 8_000;

/**
 * The last lines of output, sealed for the project. The same lines give the same text, so the
 * node still tells a job that prints from one that is silent, without reading either.
 */
export function sealedTail(sealing: Sealing, jobId: string, donor: KeyId, tail: string, random: Random): string {
  if (sealing.jobKey === null) return '';
  if (sealing.tail !== null && sealing.tail.clear === tail) return sealing.tail.sealed;
  let kept = tail;
  let sealed: string;
  // Characters that take several bytes each could make the sealed text too long: keep fewer.
  for (;;) {
    sealed = toBase64Url(sealPart(sealing.jobKey, PART.log(jobId, donor), utf8(kept), random.bytes(12)));
    if (sealed.length <= MAX_SEALED_TAIL_CHARS) break;
    kept = kept.slice(Math.ceil(kept.length / 4));
  }
  sealing.tail = { clear: tail, sealed };
  return sealed;
}
