import { describe, expect, it } from 'vitest';
import {
  CLOCK_SKEW_MS,
  MAX_PAYLOAD_BYTES,
  NectaryError,
  SUPPORTED_TYPES,
  assertNotExpired,
  fromBase64Url,
  keyPairFromSeed,
  open,
  openAs,
  seal,
  sha256Hex,
  signBytes,
  utf8,
  type Envelope,
  type ErrorCode,
} from '../../src/protocol/index.ts';
import { SeededRandom, agentJob, commandJob, doneResult } from '../../src/testkit/index.ts';

const random = new SeededRandom(7);
const project = keyPairFromSeed(random.bytes(32));
const donor = keyPairFromSeed(random.bytes(32));
const stranger = keyPairFromSeed(random.bytes(32));

function codeOf(run: () => unknown): ErrorCode | 'no error' | 'other error' {
  try {
    run();
    return 'no error';
  } catch (error) {
    return error instanceof NectaryError ? error.code : 'other error';
  }
}

describe('seal and open', () => {
  it('round-trips each kind of message', () => {
    const job = openAs('job', seal('job', agentJob(project, random), project));
    expect(job.key).toBe(project.id);
    expect(job.payload.run.kind).toBe('agent');

    const followup = openAs(
      'followup',
      seal('followup', { job_id: job.payload.job_id, project: project.id, seq: 1, prev_result: 'f'.repeat(64), instructions: 'fix X', expires_at_ms: 5 }, project),
    );
    expect(followup.payload.seq).toBe(1);

    const cancel = openAs('cancel', seal('cancel', { job_id: job.payload.job_id, project: project.id }, project));
    expect(cancel.payload.reason).toBe('');

    const result = openAs('result', seal('result', doneResult(donor, { job_id: job.payload.job_id, sha256: job.sha256 }), donor));
    expect(result.key).toBe(donor.id);
    expect(result.payload.job_sha256).toBe(job.sha256);
  });

  it('reports the hash of the exact signed bytes', () => {
    const envelope = seal('job', commandJob(project, random), project);
    expect(open(envelope).sha256).toBe(sha256Hex(fromBase64Url(envelope.payload)!));
  });

  it('survives JSON transport', () => {
    const envelope = seal('job', commandJob(project, random), project);
    expect(open(JSON.parse(JSON.stringify(envelope))).kind).toBe('job');
  });

  it('refuses to seal an invalid message or one that names another signer', () => {
    expect(codeOf(() => seal('job', { ...commandJob(project, random), attempts: 0 }, project))).toBe('bad_request');
    expect(codeOf(() => seal('job', commandJob(project, random), stranger))).toBe('bad_request');
    expect(codeOf(() => seal('result', doneResult(donor, { job_id: 'c'.repeat(32), sha256: 'd'.repeat(64) }), stranger))).toBe('bad_request');
  });

  it('refuses to seal a payload over the size limit', () => {
    const big = Array.from({ length: 4 }, () => 'x'.repeat(90_000));
    expect(codeOf(() => seal('job', commandJob(project, random, { run: { kind: 'command', argv: ['x'.repeat(10)] }, inputs: [] }), project))).toBe('no error');
    expect(
      codeOf(() =>
        seal('result', doneResult(donor, { job_id: 'c'.repeat(32), sha256: 'd'.repeat(64) }, { message: big[0], refs: big.map((note) => ({ kind: 'note', note })) }), donor),
      ),
    ).toBe('too_large');
  });
});

describe('open rejects', () => {
  const good = seal('job', agentJob(project, random), project);
  const tampered = (change: Partial<Envelope>): Envelope => ({ ...good, ...change });

  it.each([null, undefined, 42, 'text', [], {}, { type: 1 }, { ...good, payload: 5 }, { ...good, sig: null }, { ...good, key: 'me' }])(
    'the non-envelope %j as bad_request',
    (raw) => {
      expect(codeOf(() => open(raw))).toBe('bad_request');
    },
  );

  it('an unknown type as unsupported_version, listing what it supports', () => {
    try {
      open(tampered({ type: 'nectary/job.v9' }));
      expect.unreachable();
    } catch (error) {
      expect((error as NectaryError).code).toBe('unsupported_version');
      expect((error as NectaryError).details).toEqual({ supported: SUPPORTED_TYPES });
    }
  });

  it('a changed payload as bad_signature', () => {
    const other = seal('job', agentJob(project, random), project);
    expect(codeOf(() => open(tampered({ payload: other.payload })))).toBe('bad_signature');
  });

  it('a changed signature as bad_signature', () => {
    const other = seal('job', agentJob(project, random), project);
    expect(codeOf(() => open(tampered({ sig: other.sig })))).toBe('bad_signature');
    expect(codeOf(() => open(tampered({ sig: '' })))).toBe('bad_signature');
  });

  it('a signature moved to another type as bad_signature', () => {
    expect(codeOf(() => open(tampered({ type: 'nectary/cancel.v1' })))).toBe('bad_signature');
  });

  it('another key claiming the envelope as bad_signature', () => {
    expect(codeOf(() => open(tampered({ key: stranger.id })))).toBe('bad_signature');
  });

  it('a valid signature by a key the payload does not name as bad_signature', () => {
    const forged = signBytes('nectary/job.v1', fromBase64Url(good.payload)!, stranger);
    expect(codeOf(() => open(forged))).toBe('bad_signature');
  });

  it('payload or signature that is not strict base64url as bad_request', () => {
    expect(codeOf(() => open(tampered({ payload: `${good.payload}=` })))).toBe('bad_request');
    expect(codeOf(() => open(tampered({ sig: 'not base64!' })))).toBe('bad_request');
  });

  it('a signed payload that is not JSON, or not valid, as bad_request', () => {
    expect(codeOf(() => open(signBytes('nectary/job.v1', utf8('not json'), project)))).toBe('bad_request');
    expect(codeOf(() => open(signBytes('nectary/job.v1', new Uint8Array([0xff, 0xfe]), project)))).toBe('bad_request');
    expect(codeOf(() => open(signBytes('nectary/job.v1', utf8('{"job_id":1}'), project)))).toBe('bad_request');
  });

  it('a payload over the size limit as too_large, signed or not', () => {
    const huge = signBytes('nectary/job.v1', new Uint8Array(MAX_PAYLOAD_BYTES + 1), project);
    expect(codeOf(() => open(huge))).toBe('too_large');
    expect(codeOf(() => open(tampered({ payload: 'A'.repeat(MAX_PAYLOAD_BYTES * 2) })))).toBe('too_large');
  });

  it('the wrong kind in openAs as bad_request', () => {
    expect(codeOf(() => openAs('result', good))).toBe('bad_request');
  });
});

describe('forward compatibility', () => {
  it('accepts a signed payload with fields this version does not know, and drops them', () => {
    const future = { ...commandJob(project, random), priority: 'high', needs: { colour: 'blue' } };
    const opened = openAs('job', signBytes('nectary/job.v1', utf8(JSON.stringify(future)), project));
    expect(opened.payload).not.toHaveProperty('priority');
    expect(opened.payload.needs).not.toHaveProperty('colour');
  });
});

describe('expiry', () => {
  it('allows the clock skew and not one millisecond more', () => {
    expect(codeOf(() => assertNotExpired(1000, 1000))).toBe('no error');
    expect(codeOf(() => assertNotExpired(1000, 1000 + CLOCK_SKEW_MS))).toBe('no error');
    expect(codeOf(() => assertNotExpired(1000, 1001 + CLOCK_SKEW_MS))).toBe('expired');
  });
});
