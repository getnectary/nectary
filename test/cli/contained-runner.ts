// A runner module for `src/cli/donor.ts --runner`: Docker only, with a fake agent CLI in the relay's
// image and a provider the test names. Its settings come in TEST_* variables.

import { readFileSync } from 'node:fs';
import type { Clock } from '../../src/ports.ts';
import { DiskWorkspaces, DockerRunner, parsePolicy, SandboxRunner, type NodeLink, type Runner } from '../../src/donor/index.ts';
import { systemRandom } from '../../src/runtime/index.ts';
import { containedAgent } from '../donor/contained-agent.ts';

export default function (clock: Clock, link: NodeLink) {
  const { TEST_POLICY, TEST_WORK, TEST_PROVIDER, TEST_KEY } = process.env as Record<string, string>;
  const policy = parsePolicy(JSON.parse(readFileSync(TEST_POLICY!, 'utf8')));
  const docker = new DockerRunner({ clock, random: systemRandom, root: TEST_WORK!, policy: () => policy, adapters: [containedAgent(TEST_PROVIDER!, TEST_KEY!)] });
  const host: Runner = { run: () => { throw new Error('nothing runs on the machine here'); } };
  return {
    runner: new SandboxRunner({ docker, host }, () => 'docker'),
    workspaces: new DiskWorkspaces({ root: TEST_WORK!, blobs: (project, sha256) => link.getBlob(project, sha256), random: systemRandom }),
  };
}
