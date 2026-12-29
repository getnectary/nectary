// A runner module for `src/cli/worker.ts --runner`: the scripted fake, on the real clock. Builds
// shaders.pak in 150 ms, printing as it goes.

import type { Clock } from '../../src/ports.ts';
import { FakeRunner, MemoryWorkspace } from '../../src/testkit/index.ts';

export default function (clock: Clock) {
  return {
    runner: new FakeRunner(clock, {
      output: [
        { at_ms: 20, chunk: 'compiling 1/2\n' },
        { at_ms: 80, chunk: 'compiling 2/2\n' },
      ],
      files: [{ name: 'shaders.pak', content: 'packed shaders' }],
      end: { kind: 'exit', at_ms: 150, code: 0, message: 'built 2 shaders' },
    }),
    workspaces: { create: () => new MemoryWorkspace(), drop: () => undefined },
  };
}
