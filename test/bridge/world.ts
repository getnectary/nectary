// A node, a bridge on DirectProjectLink and donors on the virtual clock, for the MCP and journal
// tests. A bridge can be rebuilt over the same link and journal, as a restarted process would be.

import { Bridge, type Journal } from '../../src/bridge/index.ts';
import { Donor, type Policy, type Workspaces } from '../../src/donor/index.ts';
import { MemoryStore, Node } from '../../src/node/index.ts';
import { openAs, type KeyPair, type Run } from '../../src/protocol/index.ts';
import {
  DirectLink,
  DirectProjectLink,
  FakeRunner,
  MemoryWorkspace,
  newKeyPair,
  SeededRandom,
  T0,
  VirtualClock,
  type FakeScript,
} from '../../src/testkit/index.ts';

const keys = new SeededRandom(414);
export const project = newKeyPair(keys);
export const donorA = newKeyPair(keys);
export const donorB = newKeyPair(keys);
export const otherProject = newKeyPair(keys);

export const SUMMARISE: Run = { kind: 'agent', instructions: 'Summarise notes.md into out/summary.md', adapters: ['fake'] };

/** Prints, writes out/summary.md, a binary file and a big text file, and finishes at 50 s. */
export const SUMMARY: FakeScript = {
  output: [
    { at_ms: 1_000, chunk: 'reading notes\n' },
    { at_ms: 30_000, chunk: 'writing summary\n' },
  ],
  files: [
    { name: 'summary.md', content: 'the summary\n' },
    { name: 'blob.bin', content: new Uint8Array([0xff, 0xfe, 0x00]) },
    { name: 'big.txt', content: 'x'.repeat(70_000) },
  ],
  end: { kind: 'finish', at_ms: 50_000, message: 'Summary written.' },
};

function policy(): Policy {
  return {
    projects: { [project.id]: { kinds: ['agent', 'command'], sandboxes: ['docker'] } },
    adapters: ['fake'],
    images: [],
    resources: { cpu: 8, memory_mb: 16_384 },
    egress: [],
    max_wall_s: 7200,
    max_out_bytes: 100_000_000,
    slots: 1,
    keep_idle_ms: 3_600_000,
  };
}

class Spaces implements Workspaces {
  create(): MemoryWorkspace {
    return new MemoryWorkspace();
  }

  drop(): void {}
}

export function world(options: { journal?: Journal; script?: FakeScript } = {}) {
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  const link = new DirectProjectLink(node, project.id);
  let seed = 11;
  const bridgeOver = (journal: Journal | undefined = options.journal, key: KeyPair = project) =>
    new Bridge({
      key,
      link,
      donors: [donorA.id, donorB.id],
      clock,
      random: new SeededRandom(seed++),
      ...(journal === undefined ? {} : { journal }),
    });
  const bridge = bridgeOver();
  const donor = (key: KeyPair) => {
    const donorLink = new DirectLink(node, store, key.id);
    const runner = new FakeRunner(clock, options.script ?? SUMMARY);
    const instance = new Donor({
      key,
      link: donorLink,
      runner,
      workspaces: new Spaces(),
      policy: policy(),
      clock,
      random: new SeededRandom(key.id.length + 3),
      claimEveryMs: 15_000,
      beatEveryMs: 20_000,
    });
    instance.start();
    return { donor: instance, link: donorLink, runner };
  };
  const jobOf = (jobId: string) => openAs('job', store.getJob(project.id, jobId)!.envelope).payload;
  /** Lets the clock run while `promise` is pending, as a queen's tool call would. */
  const during = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
    const caught = promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await clock.advanceAsync(ms);
    const outcome = await caught;
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };
  return { store, clock, node, link, bridge, bridgeOver, donor, jobOf, during };
}
