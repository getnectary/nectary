// A runner module for `src/cli/worker.ts --runner` with a fault nobody catches, soon after the start.

import type { Clock } from '../../src/ports.ts';
import fake from './fake-runner.ts';

export default function (clock: Clock) {
  clock.after(50, () => {
    throw new Error('a fault nobody caught');
  });
  return fake(clock);
}
