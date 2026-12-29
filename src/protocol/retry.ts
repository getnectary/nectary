// When to send a request again. One rule for bridge and worker, so they fail the same way.

import type { NectaryError } from './errors.ts';

export interface RetryPolicy {
  /** Delay before the first retry, before jitter. */
  baseMs: number;
  /** Largest delay between two tries. */
  maxMs: number;
  /** How many retries before giving up. */
  maxRetries: number;
}

export const DEFAULT_RETRY: RetryPolicy = { baseMs: 500, maxMs: 30_000, maxRetries: 8 };

/** A request that got no reply at all (connection refused, reset, timed out). */
export const NO_REPLY = 'no_reply';

/**
 * How long to wait before retry number `retry` (1 for the first), or null to stop.
 * `random` is a number in [0, 1) from the injected random source.
 *
 * Every write in the protocol is safe to repeat, so a request with no reply is always retried.
 */
export function retryDelayMs(
  retry: number,
  failure: NectaryError | typeof NO_REPLY,
  random: number,
  policy: RetryPolicy = DEFAULT_RETRY,
): number | null {
  if (retry < 1 || retry > policy.maxRetries) return null;
  if (failure !== NO_REPLY && !failure.retryable) return null;

  const backoff = Math.min(policy.maxMs, policy.baseMs * 2 ** (retry - 1));
  // Between half and all of the backoff: clients that failed together do not return together.
  const jittered = Math.floor(backoff * (0.5 + random / 2));
  const asked = failure !== NO_REPLY && failure.retryAfterS !== null ? failure.retryAfterS * 1000 : 0;
  return Math.max(jittered, asked);
}
