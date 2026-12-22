// The project's side of sealing: a job is sealed as it leaves and a result is opened as it comes
// back, so the rest of the bridge works on a job and a result in clear. The node gets the sealed
// form only; the keys never leave this machine but wrapped for a donor the project accepts.

import { createHash } from 'node:crypto';
import {
  BlobOpener,
  BlobSealer,
  JobSchema,
  MAX_KEY_WRAPS,
  NectaryError,
  PART,
  boxPublicOf,
  fromBase64Url,
  fromUtf8,
  open,
  openAs,
  openBlob,
  openPart,
  openSecret,
  resultSecretProblem,
  seal,
  sealBlob,
  sealSecret,
  sealedBlobSize,
  sha256Hex,
  toBase64Url,
  wrapJobKey,
  type Envelope,
  type Job,
  type JobDraft,
  type KeyId,
  type KeyPair,
  type KeyWrap,
  type ProjectSecrets,
  type Result,
  type SealedReason,
} from '../protocol/index.ts';
import type { Random } from '../ports.ts';
import { arriving, piecesOf, type Arriving, type Body, type JobStatus } from '../node/index.ts';
import type { Draft } from './journal.ts';

/** Where a sealed blob is and what opens it. */
export interface BlobRef {
  stored: string;
  key: string;
}

/** A result in clear, as the queen reads it. */
export type ClearResult = Omit<Result, 'reason'> & { reason?: SealedReason };

/** Validates a job in clear and fills in its defaults. Throws `bad_request`, as signing it would. */
export function checkJob(draft: JobDraft): Job {
  const parsed = JobSchema.safeParse(draft);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  throw new NectaryError('bad_request', `invalid job: ${issues}`);
}

/**
 * Refuses a job nobody could ever run, before it is sent: it would wait in the queue until it expires.
 * Not part of `checkJob`, which also reads back jobs already sent.
 */
export function checkPlace({ needs, inputs }: Job): void {
  const { sandbox, image, resources, egress } = needs;
  // Every hop of a fetch must be in the job's egress. The first is known here; one it redirects to, only on the donor.
  const hosts = inputs.flatMap((input) => (input.kind === 'url' || input.kind === 'git' ? [new URL(input.url).hostname] : []));
  const missing = [...new Set(hosts)].filter((host) => !egress.includes(host));
  if (missing.length > 0) {
    throw new NectaryError('bad_request', `no donor can fetch its inputs: add ${missing.map((host) => JSON.stringify(host)).join(', ')} to needs.egress`, { details: { hosts: missing } });
  }
  if (resources.os === undefined || resources.os === 'linux' || (sandbox !== 'docker' && image === undefined)) return;
  const why = image === undefined ? 'sandbox "docker"' : 'an image, which runs in Docker,';
  throw new NectaryError('bad_request', `no donor can run it: ${why} is always linux, and the job asks for os ${resources.os}`, { details: { os: resources.os } });
}

/** A file to pass to a job, sealed under the project's key for that content. */
export function sealInput(secrets: ProjectSecrets, bytes: Uint8Array): { sha256: string; size: number; ref: BlobRef; sealed: Uint8Array } {
  const sha256 = sha256Hex(bytes);
  const key = secrets.blobKey(sha256);
  const sealed = sealBlob(key, bytes);
  return { sha256, size: bytes.length, ref: { stored: sha256Hex(sealed), key: toBase64Url(key) }, sealed };
}

/**
 * The same for one of any size, through drafts instead of memory; the sealed one is the caller's to
 * keep or drop. A key seals one content only, and the source may change while it is read: so it is
 * read once, into a draft nobody else writes to, and what was sealed is checked to be what was hashed.
 */
export function sealDraft(secrets: ProjectSecrets, body: Body, draft: () => Draft): { sha256: string; size: number; ref: BlobRef; sealed: Draft } {
  const clear = draft();
  const sealed = draft();
  try {
    let size = 0;
    for (const piece of piecesOf(body)) {
      size += piece.length;
      clear.write(piece);
    }
    const sha256 = clear.finish();
    const key = secrets.blobKey(sha256);
    const sealer = new BlobSealer(key);
    const again = createHash('sha256');
    for (const piece of piecesOf(clear.body())) {
      again.update(piece);
      sealed.write(sealer.update(piece));
    }
    sealed.write(sealer.final());
    if (again.digest('hex') !== sha256) throw new NectaryError('internal', 'an input changed while it was sealed');
    return { sha256, size, ref: { stored: sealed.finish(), key: toBase64Url(key) }, sealed };
  } catch (thrown) {
    sealed.drop();
    throw thrown;
  } finally {
    clear.drop();
  }
}

/**
 * Seals and signs a job for the donors it names. `refs` says, for each blob input by its clear
 * hash, the sealed blob it is in. Throws `bad_request` when no donor it goes to can be sent a key.
 */
export function sealJob(job: Job, refs: ReadonlyMap<string, BlobRef>, key: KeyPair, secrets: ProjectSecrets, random: Random): Envelope {
  const jobKey = secrets.jobKey(job.job_id);
  const about = { job_id: job.job_id, project: job.project };
  const to = job.donors.allow.filter((donor) => !job.donors.deny.includes(donor) && boxPublicOf(donor) !== null).slice(0, MAX_KEY_WRAPS);
  if (to.length === 0) throw new NectaryError('bad_request', 'the job names no donor it can be sealed for');
  const keys: KeyWrap[] = to.map((donor) => wrapJobKey(jobKey, donor, about, random.bytes(32)));

  const inputs = job.inputs.map((input) => {
    if (input.kind !== 'blob' && input.kind !== 'archive') return input;
    const ref = refs.get(input.sha256);
    if (ref === undefined) throw new NectaryError('internal', `input ${input.path} was never sealed`);
    return { ...input, ...ref };
  });
  const stored = new Map(inputs.flatMap((input) => (input.kind === 'blob' || input.kind === 'archive' ? [[input.stored, { sha256: input.stored, size: sealedBlobSize(input.size) }] as const] : [])));
  const run = job.run.kind === 'agent' ? { kind: 'agent' as const, instructions: job.run.instructions, ...(job.run.model === undefined ? {} : { model: job.run.model }) } : job.run;
  const sealed = sealSecret('job', { run, inputs }, jobKey, PART.job(job.job_id), random.bytes(12));
  const { job_id, project, created_at_ms, expires_at_ms, needs, donors, attempts } = job;
  return seal(
    'sealed_job',
    {
      job_id,
      project,
      created_at_ms,
      expires_at_ms,
      run: job.run.kind === 'agent' ? { kind: 'agent', adapters: job.run.adapters } : { kind: 'command' },
      blobs: [...stored.values()],
      needs,
      donors,
      attempts,
      keys,
      sealed,
    },
    key,
  );
}

export interface OpenedJob {
  job: Job;
  sha256: string;
  /** The sealed blob of each blob input, by its clear hash. */
  refs: Map<string, BlobRef>;
  /** A job sent before jobs were sealed: its follow-ups and results are clear too. */
  clear: boolean;
}

/**
 * A job this project signed, back in clear: from the journal, or right after it was sealed.
 * Throws as `open` does, and `bad_signature` when the sealed part does not open with this
 * project's keys.
 */
export function openJob(envelope: unknown, secrets: ProjectSecrets): OpenedJob {
  const opened = open(envelope);
  if (opened.kind === 'job') return { job: opened.payload, sha256: opened.sha256, refs: new Map(), clear: true };
  if (opened.kind !== 'sealed_job') throw new NectaryError('bad_request', `expected a job envelope, got ${opened.kind}`);
  const sealed = opened.payload;
  const secret = openSecret('job', sealed.sealed, secrets.jobKey(sealed.job_id), PART.job(sealed.job_id));
  const refs = new Map<string, BlobRef>();
  for (const input of secret.inputs) if (input.kind === 'blob' || input.kind === 'archive') refs.set(input.sha256, { stored: input.stored, key: input.key });
  const { job_id, project, created_at_ms, expires_at_ms, needs, donors, attempts } = sealed;
  const run =
    secret.run.kind === 'agent' && sealed.run.kind === 'agent'
      ? { kind: 'agent' as const, instructions: secret.run.instructions, adapters: sealed.run.adapters, ...(secret.run.model === undefined ? {} : { model: secret.run.model }) }
      : secret.run.kind === 'command' && sealed.run.kind === 'command'
        ? secret.run
        : null;
  if (run === null) throw new NectaryError('bad_request', 'the sealed part is of another kind of job');
  const job = checkJob({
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
  return { job, sha256: opened.sha256, refs, clear: false };
}

/** Which job of which project a job envelope is, whichever way the job was sent. Throws as `open` does. */
export function jobHeadOf(envelope: unknown): { job_id: string; project: KeyId } {
  const opened = open(envelope);
  if (opened.kind !== 'job' && opened.kind !== 'sealed_job') throw new NectaryError('bad_request', `expected a job envelope, got ${opened.kind}`);
  return { job_id: opened.payload.job_id, project: opened.payload.project };
}

export function jobIdOf(envelope: unknown): string {
  return jobHeadOf(envelope).job_id;
}

export interface FollowupDraft {
  job_id: string;
  project: KeyId;
  seq: number;
  prev_result: string;
  instructions: string;
  expires_at_ms: number;
}

/** A follow-up as its job is: sealed, unless the job was sent in clear before jobs were sealed. */
export function signFollowup(draft: FollowupDraft, clear: boolean, key: KeyPair, secrets: ProjectSecrets, random: Random): Envelope {
  if (clear) return seal('followup', draft, key);
  const { job_id, project, seq, prev_result, instructions, expires_at_ms } = draft;
  const sealed = sealSecret('followup', { instructions }, secrets.jobKey(job_id), PART.followup(job_id, seq), random.bytes(12));
  return seal('sealed_followup', { job_id, project, seq, prev_result, sealed, expires_at_ms }, key);
}

/** Throws unless the envelope is a follow-up, of either kind. */
export function checkFollowup(envelope: unknown): void {
  const opened = open(envelope);
  if (opened.kind !== 'followup' && opened.kind !== 'sealed_followup') {
    throw new NectaryError('bad_request', `expected a followup envelope, got ${opened.kind}`);
  }
}

/** SHA-256 of the payload an envelope carries: what names that exact message. */
export function payloadSha(envelope: Envelope): string {
  return sha256Hex(fromBase64Url(envelope.payload) ?? new Uint8Array(0));
}

export interface OpenedResult {
  payload: ClearResult;
  sha256: string;
  /** The sealed blob of each file, by name. Empty for a clear result. */
  refs: Map<string, BlobRef>;
  /** The follow-up the donor says it answered, when it says. */
  followup_sha256: string | null;
}

/**
 * Checks a result's signature and opens it. `clear`: the job was sent in clear, so its results
 * are too; any other job takes sealed results only. Throws `bad_signature` when it does not
 * verify or open, `hash_mismatch` when its sealed part is not what its clear part names.
 */
export function openResult(envelope: unknown, jobKey: Uint8Array, clear: boolean): OpenedResult {
  let opened;
  try {
    opened = clear ? openAs('result', envelope) : openAs('sealed_result', envelope);
  } catch (thrown) {
    const why = thrown instanceof Error ? thrown.message : String(thrown);
    throw new NectaryError('bad_signature', `a result of the job does not verify: ${why}`);
  }
  if (opened.kind === 'result') return { payload: opened.payload, sha256: opened.sha256, refs: new Map(), followup_sha256: null };
  const result = opened.payload;
  let secret;
  try {
    secret =
      result.sealed === undefined
        ? { message: '', files: [], refs: [], claimed: {} }
        : openSecret('result', result.sealed, jobKey, PART.result(result.job_id, result.seq, result.donor));
  } catch (thrown) {
    const why = thrown instanceof Error ? thrown.message : String(thrown);
    throw new NectaryError('bad_signature', `a result of the job does not verify: ${why}`);
  }
  const problem = resultSecretProblem(result, secret);
  if (problem !== null) throw new NectaryError('hash_mismatch', `a result of the job does not hold together: ${problem}`);
  const { job_id, job_sha256, seq, donor, status, reason, exit_code, sandbox, platform, timings, started_at_ms, finished_at_ms } = result;
  const payload: ClearResult = {
    job_id,
    job_sha256,
    seq,
    donor,
    status,
    message: secret.message,
    files: secret.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
    refs: secret.refs,
    claimed: secret.claimed,
    timings,
    started_at_ms,
    finished_at_ms,
  };
  if (reason !== undefined) payload.reason = reason;
  if (exit_code !== undefined) payload.exit_code = exit_code;
  if (sandbox !== undefined) payload.sandbox = sandbox;
  if (platform !== undefined) payload.platform = platform;
  const refs = new Map(secret.files.map((file) => [file.name, { stored: file.stored, key: file.key }]));
  return { payload, sha256: opened.sha256, refs, followup_sha256: result.followup_sha256 ?? null };
}

/** The clear bytes of a sealed blob as the node gave it, or null when it is not that blob or does not open. */
export function openStored(ref: BlobRef, sealed: Uint8Array): Uint8Array | null {
  const key = fromBase64Url(ref.key);
  if (key === null || sha256Hex(sealed) !== ref.stored) return null;
  return openBlob(key, sealed);
}

/** The same as it comes, into `write`. False when it is not that blob: then none of what was written is any good. */
export async function openArriving(ref: BlobRef, from: Arriving, write: (clear: Uint8Array) => void): Promise<boolean> {
  const key = fromBase64Url(ref.key);
  if (key === null) return false;
  const opener = new BlobOpener(key);
  const hash = createHash('sha256');
  for await (const chunk of arriving(from)) {
    hash.update(chunk);
    const clear = opener.update(chunk);
    if (clear === null) return false;
    write(clear);
  }
  const last = opener.final();
  if (last === null || hash.digest('hex') !== ref.stored) return false;
  write(last);
  return true;
}

/** The lines a donor sealed for the project in a heartbeat; '' when they do not open. */
export function openTail(sealedTail: string, jobKey: Uint8Array, jobId: string, donor: KeyId): string {
  const bytes = fromBase64Url(sealedTail);
  const clear = bytes === null ? null : openPart(jobKey, PART.log(jobId, donor), bytes);
  if (clear === null) return '';
  try {
    return fromUtf8(clear);
  } catch {
    return '';
  }
}

/**
 * A status as the project reads it: with what the work last printed in clear, whether it runs or a donor holds it and says why.
 * `unsigned` is a tail that came in clear for a job that is sealed (`sealed`, the default): the node could have
 * written it, so it is not the job's output and is given apart.
 */
export function openStatus(status: JobStatus, secrets: ProjectSecrets, sealed = true): JobStatus & { unsigned?: string } {
  const { worker } = status;
  if (worker?.progress === null || worker?.progress === undefined) return status;
  const { sealed_tail, tail, ...progress } = worker.progress;
  if (sealed_tail !== undefined) {
    return { ...status, worker: { ...worker, progress: { ...progress, tail: openTail(sealed_tail, secrets.jobKey(status.job_id), status.job_id, worker.donor) } } };
  }
  if (!sealed || tail === undefined || tail === '') return status;
  return { ...status, worker: { ...worker, progress }, unsigned: tail };
}
