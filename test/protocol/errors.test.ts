import { describe, expect, it } from 'vitest';
import {
  ALL_ERROR_CODES,
  ERROR_CODES,
  NectaryError,
  asNectaryError,
  errorFromWire,
  errorToWire,
} from '../../src/protocol/index.ts';

describe('error codes', () => {
  it('is the closed list agreed in ARCHITECTURE.md', () => {
    expect(
      ALL_ERROR_CODES.map((code) => `${code} ${ERROR_CODES[code].http} ${ERROR_CODES[code].retryable ? 'retry' : 'stop'}`),
    ).toMatchInlineSnapshot(`
      [
        "bad_request 400 stop",
        "bad_signature 400 stop",
        "unsupported_version 400 stop",
        "expired 400 stop",
        "unauthenticated 401 stop",
        "forbidden 403 stop",
        "not_found 404 stop",
        "state_conflict 409 stop",
        "lease_expired 409 stop",
        "donor_lost 409 stop",
        "hash_mismatch 422 retry",
        "missing_blobs 422 stop",
        "too_large 413 stop",
        "rate_limited 429 retry",
        "quota_exceeded 429 stop",
        "unavailable 503 retry",
        "internal 500 retry",
      ]
    `);
  });

  it.each(ALL_ERROR_CODES)('%s survives the wire', (code) => {
    const original = new NectaryError(code, 'human text', { details: { state: 'queued' }, retryAfterS: 7 });
    const back = errorFromWire(JSON.parse(JSON.stringify(errorToWire(original))));
    expect(back.code).toBe(code);
    expect(back.message).toBe('human text');
    expect(back.details).toEqual({ state: 'queued' });
    expect(back.retryAfterS).toBe(7);
    expect(back.http).toBe(ERROR_CODES[code].http);
  });

  it('takes retryable from its own table, not from the peer', () => {
    const lying = { error: { code: 'forbidden', message: '', retryable: true } };
    expect(errorFromWire(lying).retryable).toBe(false);
  });

  it('turns an unknown code into internal and keeps the peer code for the log', () => {
    const error = errorFromWire({ error: { code: 'brand_new_code', message: 'x' } });
    expect(error.code).toBe('internal');
    expect(error.details).toEqual({ peer_code: 'brand_new_code' });
  });

  it.each([null, undefined, 'text', 42, {}, { error: null }, { error: { message: 'no code' } }, []])(
    'turns the garbage body %j into internal without throwing',
    (body) => {
      expect(errorFromWire(body).code).toBe('internal');
    },
  );

  it('wraps anything thrown', () => {
    const known = new NectaryError('not_found', 'x');
    expect(asNectaryError(known)).toBe(known);
    expect(asNectaryError(new TypeError('boom')).code).toBe('internal');
    expect(asNectaryError('boom').message).toBe('boom');
  });
});
