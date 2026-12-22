// A folder larger than the memory it may take goes from the queen's disk to a job, and a file as large
// comes back: over real HTTP, with the node, the donor and the bridge in this one process.
// NECTARY_LARGE_MB makes it larger, to try by hand.

import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { Bridge, DirJournal, HttpProjectLink, tools } from '../../src/bridge/index.ts';
import { DiskLedger, DiskWorkspaces, Donor, HostRunner, HttpNodeLink, SealedInputs, type Policy } from '../../src/donor/index.ts';
import { fileBody, hashBody, Node, NodeServer, SqliteStore } from '../../src/node/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const MB = 1024 * 1024;
const SIZE_MB = Number(process.env.NECTARY_LARGE_MB ?? 160);
/** For everything in this process together, whatever the size. */
const MEMORY_MB = 20;

// What is held is measured, not what the collector has yet to take: that depends on how busy the machine is.
// V8 frees the buffers it collected on another thread, and counts them as held until then: here it frees them at once.
setFlagsFromString('--expose-gc');
setFlagsFromString('--no-concurrent-array-buffer-sweeping');
const collect = runInNewContext('gc') as () => void;

describe('a job with a large folder and a large result', () => {
  it('carries both whole, with memory that does not grow with their size', { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nectary-large-'));
    const keys = new SeededRandom(600);
    const [project, donorKey] = [newKeyPair(keys), newKeyPair(keys)];
    mkdirSync(join(dir, 'repo', 'data'), { recursive: true });
    const fd = openSync(join(dir, 'repo', 'data', 'big.bin'), 'w');
    for (let at = 0; at < SIZE_MB; at += 1) writeSync(fd, keys.bytes(4096)), writeSync(fd, new Uint8Array(MB - 4096).fill(at));
    closeSync(fd);
    const sent = hashBody(fileBody(join(dir, 'repo', 'data', 'big.bin')));

    const store = new SqliteStore(join(dir, 'node.db'));
    const node = new Node(store, systemClock, systemRandom);
    const server = new NodeServer({ node, clock: systemClock, random: systemRandom, admitted: { projects: [project.id], donors: [donorKey.id] } });
    const url = await server.listen();
    const link = new HttpNodeLink({ url, key: donorKey });
    const inputs = new SealedInputs();
    const max_out_bytes = (SIZE_MB + 1) * MB;
    const policy: Policy = {
      projects: { [project.id]: { kinds: ['command'], sandboxes: ['host'] } },
      adapters: [],
      images: [],
      resources: { cpu: 1, memory_mb: 1024 },
      egress: [],
      max_wall_s: 7200,
      max_out_bytes,
      slots: 1,
      keep_idle_ms: 60_000,
    };
    const donor = new Donor({
      key: donorKey,
      box: donorKey.box,
      inputs,
      link,
      runner: new HostRunner({ clock: systemClock }),
      workspaces: new DiskWorkspaces({ root: join(dir, 'donor'), blobs: inputs.source((p, sha) => link.getBlob(p, sha)), random: systemRandom }),
      ledger: new DiskLedger(join(dir, 'donor', 'ledger')),
      policy,
      clock: systemClock,
      random: systemRandom,
      claimEveryMs: 50,
      beatEveryMs: 500,
    });
    const bridge = new Bridge({
      key: project,
      secrets: project.secrets,
      link: new HttpProjectLink({ url, key: project }),
      donors: [donorKey.id],
      clock: systemClock,
      random: systemRandom,
      journal: new DirJournal(join(dir, 'journal')),
    });
    const call = (name: string, args: Record<string, unknown>) => tools(bridge, { cwd: dir }).find((tool) => tool.name === name)!.call(args) as Promise<Record<string, unknown>>;

    const held = (): number => (collect(), process.memoryUsage().arrayBuffers);
    const before = held();
    let peak = 0;
    const watch = setInterval(() => (peak = Math.max(peak, held() - before)), 50);
    donor.start();
    try {
      const started = await call('start', {
        run: { kind: 'command', argv: ['cp', 'repo/data/big.bin', 'out/back.bin'] },
        files: [{ from: 'repo' }],
        needs: { sandbox: 'host', max_out_bytes },
      });
      const job_id = started.job_id as string;
      let view = await call('wait', { job_id, max_s: 10 });
      for (let tries = 0; view.settled !== true && tries < 5; tries += 1) view = await call('wait', { job_id, max_s: 10 });
      expect(view, JSON.stringify(view)).toMatchObject({ state: 'done' });
      await call('get_file', { job_id, name: 'back.bin', save_to: 'back.bin' });
      expect(hashBody(fileBody(join(dir, 'back.bin')))).toBe(sent);
      expect(statSync(join(dir, 'back.bin')).mode & 0o600).toBe(0o600);
      expect(readdirSync(dir).filter((name) => name.endsWith('.part'))).toEqual([]);
      expect(readdirSync(join(dir, 'journal', 'blobs'))).toHaveLength(1);
      if (process.env.NECTARY_LARGE_MB !== undefined) console.log(`peak ${Math.round(peak / MB)} MB for ${SIZE_MB} MB each way; ${JSON.stringify((await bridge.result(job_id)).timings)}`);
      expect(peak / MB).toBeLessThan(MEMORY_MB);
    } finally {
      clearInterval(watch);
      donor.stop();
      await server.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
