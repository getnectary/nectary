import { describe, expect, it } from 'vitest';
import {
  ALL_SEALED_REASONS,
  JobSecretSchema,
  MAX_KEY_WRAPS,
  NectaryError,
  PART,
  ResultSecretSchema,
  SEALED_REASONS_BY_STATUS,
  SealedJobSchema,
  SealedResultSchema,
  donorBoxFromSeed,
  jobSecretProblem,
  keyPairFromSeed,
  open,
  openAs,
  openSecret,
  projectSecretsFromSeed,
  resultSecretProblem,
  seal,
  sealSecret,
  sealedBlobSize,
  sha256Hex,
  toBase64Url,
  utf8,
  wrapJobKey,
  type JobSecretDraft,
  type ResultSecretDraft,
  type SealedJobDraft,
  type SealedResultDraft,
} from '../../src/protocol/index.ts';

const seed = (byte: number) => new Uint8Array(32).fill(byte);
const nonce = (byte: number) => new Uint8Array(12).fill(byte);
const project = keyPairFromSeed(seed(1));
const donor = keyPairFromSeed(seed(2));
const donorBox = donorBoxFromSeed(seed(2));
const other = keyPairFromSeed(seed(3));
const JOB = 'a'.repeat(32);
const jobKey = projectSecretsFromSeed(seed(1)).jobKey(JOB);
const about = { job_id: JOB, project: project.id };
const INSTRUCTIONS = 'sum the numbers in numbers.txt and write the total to out/total.txt';
const blobKey = toBase64Url(seed(7));
const clearHash = 'c'.repeat(64);
const storedHash = 'd'.repeat(64);

function codeOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof NectaryError) return error.code;
    throw error;
  }
  return 'no error';
}

function jobSecret(overrides: Partial<JobSecretDraft> = {}): JobSecretDraft {
  return {
    run: { kind: 'agent', instructions: INSTRUCTIONS, model: 'some-model' },
    inputs: [{ kind: 'blob', sha256: clearHash, size: 100, path: 'numbers.txt', stored: storedHash, key: blobKey }],
    ...overrides,
  };
}

function sealedJob(overrides: Partial<SealedJobDraft> = {}): SealedJobDraft {
  return {
    job_id: JOB,
    project: project.id,
    created_at_ms: 1000,
    expires_at_ms: 2000,
    run: { kind: 'agent', adapters: ['fake'] },
    blobs: [{ sha256: storedHash, size: sealedBlobSize(100) }],
    donors: { allow: [donor.id] },
    keys: [wrapJobKey(jobKey, donor.id, about, seed(9))],
    sealed: sealSecret('job', jobSecret(), jobKey, PART.job(JOB), nonce(1)),
    ...overrides,
  };
}

function resultSecret(overrides: Partial<ResultSecretDraft> = {}): ResultSecretDraft {
  return {
    message: 'the total is 42',
    files: [{ name: 'total.txt', size: 2, sha256: clearHash, stored: storedHash, key: blobKey }],
    ...overrides,
  };
}

function sealedResult(overrides: Partial<SealedResultDraft> = {}): SealedResultDraft {
  return {
    job_id: JOB,
    job_sha256: 'e'.repeat(64),
    seq: 0,
    donor: donor.id,
    status: 'done',
    blobs: [{ sha256: storedHash, size: sealedBlobSize(2) }],
    started_at_ms: 1000,
    finished_at_ms: 1500,
    sealed: sealSecret('result', resultSecret(), jobKey, PART.result(JOB, 0, donor.id), nonce(2)),
    ...overrides,
  };
}

describe('a sealed job', () => {
  it('goes from the project to the donor: signed, opened with the wrap, and the same as it was written', () => {
    const envelope = seal('sealed_job', sealedJob(), project);
    const opened = openAs('sealed_job', envelope);
    const wrap = opened.payload.keys.find((entry) => entry.donor === donorBox.id)!;
    const key = donorBox.unwrap(wrap, { job_id: opened.payload.job_id, project: opened.payload.project })!;
    const secret = openSecret('job', opened.payload.sealed, key, PART.job(opened.payload.job_id));
    expect(secret).toEqual(JobSecretSchema.parse(jobSecret()));
    expect(jobSecretProblem(opened.payload, secret)).toBeNull();
  });

  it('shows whoever carries it neither the instructions, nor a file name, nor a clear hash, nor a key, nor the model', () => {
    const envelope = seal('sealed_job', sealedJob(), project);
    const carried = Buffer.from(envelope.payload, 'base64url').toString('utf8');
    for (const secret of [INSTRUCTIONS, 'numbers.txt', clearHash, blobKey, 'some-model']) {
      expect(carried).not.toContain(secret);
      expect(Buffer.from(carried).includes(Buffer.from(secret.slice(0, 12)))).toBe(false);
    }
    expect(carried).toContain(storedHash);
  });

  it('fills in the same defaults as a clear job', () => {
    const job = SealedJobSchema.parse(sealedJob({ donors: undefined, blobs: undefined, sealed: sealSecret('job', jobSecret({ inputs: [] }), jobKey, PART.job(JOB), nonce(1)) }));
    expect(job.attempts).toBe(1);
    expect(job.blobs).toEqual([]);
    expect(job.donors).toEqual({ allow: [], deny: [] });
    expect(job.needs.sandbox).toBe('docker');
  });

  it('is its own type on the wire, and is not taken for a follow-up', () => {
    const envelope = seal('sealed_job', sealedJob(), project);
    expect(envelope.type).toBe('nectary/job.v2');
    expect(open(envelope).kind).toBe('sealed_job');
    expect(codeOf(() => openAs('sealed_followup', envelope))).toBe('bad_request');
    expect(codeOf(() => open({ ...envelope, type: 'nectary/followup.v2' }))).toBe('bad_signature');
  });

  it('must be signed by its project', () => {
    expect(codeOf(() => seal('sealed_job', sealedJob(), other))).toBe('bad_request');
  });

  it.each([
    ['no wrap at all', { keys: [] }],
    ['two wraps for one donor', { keys: [wrapJobKey(jobKey, donor.id, about, seed(9)), wrapJobKey(jobKey, donor.id, about, seed(8))] }],
    ['a wrap for a donor the job does not allow', { keys: [wrapJobKey(jobKey, other.id, about, seed(9))] }],
    ['a wrap for a donor the job denies', { donors: { allow: [], deny: [donor.id] } }],
    ['a wrap that is not the size of one', { keys: [{ donor: donor.id, epk: 'abc', box: 'abc' }] }],
    ['the same blob twice', { blobs: [{ sha256: storedHash, size: 1 }, { sha256: storedHash, size: 1 }] }],
    ['no sealed part', { sealed: '' }],
    ['a sealed part that is not base64url', { sealed: 'not base64 !' }],
    ['an expiry before its creation', { expires_at_ms: 1000 }],
    ['an agent job that names no CLI', { run: { kind: 'agent', adapters: [] } }],
  ] as [string, Record<string, unknown>][])('refuses %s', (_name, overrides) => {
    expect(SealedJobSchema.safeParse({ ...sealedJob(), ...overrides }).success).toBe(false);
  });

  it('never carries in clear what belongs in the sealed part, even when a caller puts it there', () => {
    const draft = { ...sealedJob(), run: { kind: 'agent', adapters: ['fake'], instructions: INSTRUCTIONS, model: 'some-model' }, inputs: [{ path: 'numbers.txt' }] };
    const carried = Buffer.from(seal('sealed_job', draft as SealedJobDraft, project).payload, 'base64url').toString('utf8');
    for (const secret of [INSTRUCTIONS, 'some-model', 'numbers.txt']) expect(carried).not.toContain(secret);
  });

  it('takes as many wraps as the limit and no more', () => {
    const wraps = (count: number) =>
      Array.from({ length: count }, (_unused, index) => {
        const bytes = new Uint8Array(32);
        bytes[0] = index & 0xff;
        bytes[1] = index >> 8;
        return { donor: keyPairFromSeed(bytes).id, epk: 'A'.repeat(43), box: 'A'.repeat(64) };
      });
    expect(SealedJobSchema.safeParse(sealedJob({ donors: {}, keys: wraps(MAX_KEY_WRAPS) })).success).toBe(true);
    expect(SealedJobSchema.safeParse(sealedJob({ donors: {}, keys: wraps(MAX_KEY_WRAPS + 1) })).success).toBe(false);
    expect(() => seal('sealed_job', sealedJob({ donors: {}, keys: wraps(MAX_KEY_WRAPS) }), project)).not.toThrow();
  });
});

describe('the sealed part of a job', () => {
  const job = SealedJobSchema.parse(sealedJob());

  it('does not open for a donor with no wrap, nor with the key of another job', () => {
    const stranger = donorBoxFromSeed(seed(3));
    expect(stranger.unwrap(job.keys[0]!, about)).toBeNull();
    const wrong = projectSecretsFromSeed(seed(1)).jobKey('b'.repeat(32));
    expect(codeOf(() => openSecret('job', job.sealed, wrong, PART.job(JOB)))).toBe('bad_signature');
  });

  it('does not open once a character of it changed, nor as the sealed part of something else', () => {
    const changed = (job.sealed[10] === 'A' ? 'B' : 'A');
    const tampered = job.sealed.slice(0, 10) + changed + job.sealed.slice(11);
    expect(codeOf(() => openSecret('job', tampered, jobKey, PART.job(JOB)))).toBe('bad_signature');
    expect(codeOf(() => openSecret('job', job.sealed, jobKey, PART.followup(JOB, 1)))).toBe('bad_signature');
    expect(codeOf(() => openSecret('job', 'not base64 !', jobKey, PART.job(JOB)))).toBe('bad_signature');
  });

  it('is refused when it opens and is not what a job says: bad_request, never a half-read job', () => {
    const followup = sealSecret('followup', { instructions: 'x' }, jobKey, PART.job(JOB), nonce(3));
    expect(codeOf(() => openSecret('job', followup, jobKey, PART.job(JOB)))).toBe('bad_request');
    const notJson = toBase64Url(new Uint8Array([...nonce(4)]));
    expect(codeOf(() => openSecret('job', notJson, jobKey, PART.job(JOB)))).toBe('bad_signature');
  });

  it.each([
    ['an input under out/', { inputs: [{ kind: 'url', url: 'https://example.org/a', sha256: clearHash, path: 'out/a' }] }],
    ['two inputs at one path', { inputs: [
      { kind: 'url', url: 'https://example.org/a', sha256: clearHash, path: 'a' },
      { kind: 'url', url: 'https://example.org/b', sha256: clearHash, path: 'a' },
    ] }],
    ['a path that leaves the folder', { inputs: [{ kind: 'blob', sha256: clearHash, size: 1, path: '../a', stored: storedHash, key: blobKey }] }],
    ['a blob input with no key', { inputs: [{ kind: 'blob', sha256: clearHash, size: 1, path: 'a', stored: storedHash }] }],
    ['empty instructions', { run: { kind: 'agent', instructions: '' } }],
    ['a context the job does not carry', { run: { kind: 'agent', instructions: 'x', context: ['AGENTS.md'] } }],
    ['a command with no words', { run: { kind: 'command', argv: [] } }],
  ] as [string, Record<string, unknown>][])('cannot be sealed with %s', (_name, overrides) => {
    expect(codeOf(() => sealSecret('job', { ...jobSecret(), ...overrides } as JobSecretDraft, jobKey, PART.job(JOB), nonce(1)))).toBe('bad_request');
  });

  it('must be of the same kind as the clear part, and use exactly the blobs it names, at their sealed size', () => {
    const secret = JobSecretSchema.parse(jobSecret());
    expect(jobSecretProblem(job, secret)).toBeNull();
    expect(jobSecretProblem(job, JobSecretSchema.parse(jobSecret({ run: { kind: 'command', argv: ['true'] } })))).toMatch(/another kind/);
    expect(jobSecretProblem(job, JobSecretSchema.parse(jobSecret({ inputs: [] })))).toMatch(/does not use/);
    expect(jobSecretProblem(SealedJobSchema.parse(sealedJob({ blobs: [] })), secret)).toMatch(/does not name/);
    expect(jobSecretProblem(SealedJobSchema.parse(sealedJob({ blobs: [{ sha256: storedHash, size: 100 }] })), secret)).toMatch(/size/);
  });

  it('says what the agent is to work by in the sealed part, and nothing of it in the clear one', () => {
    const run = { kind: 'agent' as const, instructions: INSTRUCTIONS, context: ['numbers.txt'] };
    const sealed = sealSecret('job', jobSecret({ run }), jobKey, PART.job(JOB), nonce(1));
    expect(openSecret('job', sealed, jobKey, PART.job(JOB)).run).toEqual(run);
    expect(SealedJobSchema.parse({ ...sealedJob(), run: { kind: 'agent', adapters: ['fake'], context: ['numbers.txt'] } }).run).toEqual({ kind: 'agent', adapters: ['fake'] });
  });

  it('takes a folder as an archive: a sealed blob like any other, named in the clear part, its path and hash only in the sealed one', () => {
    const archive = { kind: 'archive' as const, sha256: clearHash, size: 100, path: 'repo', stored: storedHash, key: blobKey };
    const secret = JobSecretSchema.parse(jobSecret({ inputs: [archive] }));
    expect(secret.inputs).toEqual([archive]);
    expect(jobSecretProblem(job, secret)).toBeNull();
    expect(jobSecretProblem(SealedJobSchema.parse(sealedJob({ blobs: [] })), secret)).toMatch(/does not name/);
    expect(jobSecretProblem(SealedJobSchema.parse(sealedJob({ blobs: [{ sha256: storedHash, size: 100 }] })), secret)).toMatch(/size/);
    for (const wrong of [{ ...archive, path: '../repo' }, { ...archive, path: 'out/repo' }, { ...archive, key: 'short' }, { ...archive, stored: undefined }]) {
      expect(JobSecretSchema.safeParse(jobSecret({ inputs: [wrong as typeof archive] })).success).toBe(false);
    }
    // Next to a file at the same path it is a duplicate, as two files would be.
    expect(JobSecretSchema.safeParse(jobSecret({ inputs: [archive, { ...archive, kind: 'blob' }] })).success).toBe(false);
  });
});

describe('a sealed follow-up', () => {
  it('goes round, and opens only as the follow-up with its own seq', () => {
    const sealed = sealSecret('followup', { instructions: 'now double it' }, jobKey, PART.followup(JOB, 1), nonce(5));
    const envelope = seal('sealed_followup', { job_id: JOB, project: project.id, seq: 1, prev_result: 'f'.repeat(64), sealed, expires_at_ms: 5000 }, project);
    expect(envelope.type).toBe('nectary/followup.v2');
    expect(Buffer.from(envelope.payload, 'base64url').toString('utf8')).not.toContain('double');
    const opened = openAs('sealed_followup', envelope).payload;
    expect(openSecret('followup', opened.sealed, jobKey, PART.followup(JOB, opened.seq))).toEqual({ instructions: 'now double it' });
    expect(codeOf(() => openSecret('followup', opened.sealed, jobKey, PART.followup(JOB, 2)))).toBe('bad_signature');
    expect(codeOf(() => openSecret('job', opened.sealed, jobKey, PART.job(JOB)))).toBe('bad_signature');
  });
});

describe('a sealed result', () => {
  it('goes from the donor to the project, and shows whoever carries it neither message nor file names', () => {
    const envelope = seal('sealed_result', sealedResult(), donor);
    expect(envelope.type).toBe('nectary/result.v2');
    const carried = Buffer.from(envelope.payload, 'base64url').toString('utf8');
    for (const secret of ['the total is 42', 'total.txt', clearHash, blobKey]) expect(carried).not.toContain(secret);
    const opened = openAs('sealed_result', envelope).payload;
    const secret = openSecret('result', opened.sealed!, jobKey, PART.result(JOB, opened.seq, opened.donor));
    expect(secret).toEqual(ResultSecretSchema.parse(resultSecret()));
    expect(resultSecretProblem(opened, secret)).toBeNull();
  });

  it('does not open as the result of another donor or of another seq', () => {
    const result = SealedResultSchema.parse(sealedResult());
    expect(codeOf(() => openSecret('result', result.sealed!, jobKey, PART.result(JOB, 0, other.id)))).toBe('bad_signature');
    expect(codeOf(() => openSecret('result', result.sealed!, jobKey, PART.result(JOB, 1, donor.id)))).toBe('bad_signature');
  });

  it('must be signed by its donor', () => {
    expect(codeOf(() => seal('sealed_result', sealedResult(), other))).toBe('bad_request');
  });

  it('names the follow-up it answers, and the first result names none', () => {
    const followup = sha256Hex(utf8('a follow-up'));
    const sealed = sealSecret('result', resultSecret({ files: [] }), jobKey, PART.result(JOB, 1, donor.id), nonce(2));
    expect(SealedResultSchema.safeParse(sealedResult({ seq: 1, followup_sha256: followup, blobs: [], sealed })).success).toBe(true);
    expect(SealedResultSchema.safeParse(sealedResult({ seq: 1, blobs: [], sealed })).success).toBe(false);
    expect(SealedResultSchema.safeParse(sealedResult({ seq: 0, followup_sha256: followup })).success).toBe(false);
  });

  it('may have no sealed part when there is nothing to say, but then no blobs either', () => {
    expect(SealedResultSchema.safeParse(sealedResult({ sealed: undefined, blobs: [] })).success).toBe(true);
    expect(SealedResultSchema.safeParse(sealedResult({ sealed: undefined })).success).toBe(false);
  });

  it('lets a donor with no key say so: refused, sealed_unreadable, and nothing sealed', () => {
    const refusal = sealedResult({ status: 'refused', reason: 'sealed_unreadable', blobs: [], sealed: undefined });
    expect(() => seal('sealed_result', refusal, donor)).not.toThrow();
    expect(SealedResultSchema.safeParse({ ...refusal, sealed: sealedResult().sealed }).success).toBe(false);
    expect(SealedResultSchema.safeParse(sealedResult({ status: 'failed', reason: 'sealed_unreadable', blobs: [], sealed: undefined })).success).toBe(false);
  });

  it('keeps the rule of a reason for every status but done, from a list with no repeats', () => {
    expect(new Set(ALL_SEALED_REASONS).size).toBe(ALL_SEALED_REASONS.length);
    expect(SEALED_REASONS_BY_STATUS.refused).toContain('policy_project');
    expect(SealedResultSchema.safeParse(sealedResult({ status: 'failed' })).success).toBe(false);
    expect(SealedResultSchema.safeParse(sealedResult({ reason: 'agent_crashed' })).success).toBe(false);
    expect(SealedResultSchema.safeParse(sealedResult({ status: 'failed', reason: 'agent_crashed' })).success).toBe(true);
    expect(SealedResultSchema.safeParse(sealedResult({ finished_at_ms: 999 })).success).toBe(false);
  });

  it('must use exactly the blobs it names, at their sealed size, and no file name twice', () => {
    const result = SealedResultSchema.parse(sealedResult());
    expect(resultSecretProblem(result, ResultSecretSchema.parse(resultSecret({ files: [] })))).toMatch(/does not use/);
    expect(resultSecretProblem(SealedResultSchema.parse(sealedResult({ blobs: [{ sha256: storedHash, size: 2 }] })), ResultSecretSchema.parse(resultSecret()))).toMatch(/size/);
    const twice = [...resultSecret().files!, ...resultSecret().files!];
    expect(codeOf(() => sealSecret('result', resultSecret({ files: twice }), jobKey, PART.result(JOB, 0, donor.id), nonce(2)))).toBe('bad_request');
  });
});
