import { describe, expect, it } from 'vitest';
import { ALL_ERROR_CODES, DEFAULT_RETRY, ERROR_CODES, NO_REPLY, NectaryError, retryDelayMs } from '../../src/protocol/index.ts';
import { SeededRandom } from '../../src/testkit/index.ts';

const unavailable = new NectaryError('unavailable', 'x');

describe('retry rule', () => {
  it.each(ALL_ERROR_CODES)('%s is retried only if its code says so', (code) => {
    const delay = retryDelayMs(1, new NectaryError(code, 'x'), 0.5);
    expect(delay !== null).toBe(ERROR_CODES[code].retryable);
  });

  it('always retries a request that got no reply', () => {
    expect(retryDelayMs(1, NO_REPLY, 0)).not.toBeNull();
  });

  it('doubles the wait each time, up to the cap', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8].map((retry) => retryDelayMs(retry, unavailable, 0.999999));
    expect(delays.map((delay) => Math.round(delay! / 100) * 100)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it('keeps the jitter between half and all of the backoff', () => {
    const random = new SeededRandom(3);
    for (let i = 0; i < 500; i++) {
      const delay = retryDelayMs(3, unavailable, random.float())!;
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(2000);
    }
  });

  it('gives up after the last retry, and never retries a non-positive count', () => {
    expect(retryDelayMs(DEFAULT_RETRY.maxRetries, unavailable, 0)).not.toBeNull();
    expect(retryDelayMs(DEFAULT_RETRY.maxRetries + 1, unavailable, 0)).toBeNull();
    expect(retryDelayMs(0, unavailable, 0)).toBeNull();
  });

  it('waits at least as long as the node asked', () => {
    const limited = new NectaryError('rate_limited', 'x', { retryAfterS: 120 });
    expect(retryDelayMs(1, limited, 0)).toBe(120_000);
  });

  it('does not retry a quota error even if the node sent a retry time', () => {
    expect(retryDelayMs(1, new NectaryError('quota_exceeded', 'x', { retryAfterS: 5 }), 0)).toBeNull();
  });
});
