// The only file allowed to touch the real clock and the real random source.
// `test/architecture.test.ts` enforces this.

import { randomBytes } from 'node:crypto';
import type { Clock, Random } from '../ports.ts';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  after(delayMs, fn) {
    // setTimeout holds at most 2^31 - 1 ms (24.8 days) and fires at once beyond that, so a longer
    // wait is taken in steps.
    const dueAt = Date.now() + delayMs;
    let timer: ReturnType<typeof setTimeout>;
    const arm = (): void => {
      const left = dueAt - Date.now();
      timer = left > MAX_TIMEOUT_MS ? setTimeout(arm, MAX_TIMEOUT_MS) : setTimeout(fn, Math.max(0, left));
    };
    arm();
    return () => clearTimeout(timer);
  },
};

export const systemRandom: Random = {
  bytes: (length) => new Uint8Array(randomBytes(length)),
  float: () => randomBytes(4).readUInt32BE(0) / 0x1_0000_0000,
};
