// What only a store on disk can show: a node rebuilt over the same file, after `recover()`, carries
// on with what the one before had. The suite every store must pass is in store.test.ts.

import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Bridge } from '../../src/bridge/index.ts';
import { Donor, type Policy, type Workspaces } from '../../src/donor/index.ts';
import { Node, SqliteStore, type Store } from '../../src/node/index.ts';
import { DatabaseSync } from 'node:sqlite';
import { NectaryError, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import {
  DirectLink,
  DirectProjectLink,
  FakeRunner,
  MemoryWorkspace,
  newKeyPair,
  ScopedClock,
  SeededRandom,
  T0,
  VirtualClock,
} from '../../src/testkit/index.ts';

const keys = new SeededRandom(1616);
const project = newKeyPair(keys);
const donorKey = newKeyPair(keys);

const dirs: string[] = [];
const open: SqliteStore[] = [];
afterEach(() => {
  for (const store of open.splice(0)) {
    try {
      store.close();
    } catch {
      // Closed by the test already.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-sqlite-'));
  dirs.push(dir);
  return join(dir, 'node.db');
}

function sqlite(path: string): SqliteStore {
  const store = new SqliteStore(path);
  open.push(store);
  return store;
}

describe.skipIf(process.platform === 'win32')('the file of the store', () => {
  const modes = (path: string) => [path, `${path}-wal`, `${path}-shm`].map((file) => (statSync(file).mode & 0o777).toString(8));

  it('is for its owner only, and so are the files SQLite keeps beside it', () => {
    const path = dbFile();
    sqlite(path).putBlob(project.id, sha256Hex(utf8('x')), utf8('x'));
    expect(modes(path)).toEqual(['600', '600', '600']);
  });

  it('one that others could read is closed to them when the node opens it', () => {
    const path = dbFile();
    const first = new SqliteStore(path);
    first.putBlob(project.id, sha256Hex(utf8('x')), utf8('x'));
    for (const file of [path, `${path}-wal`, `${path}-shm`]) chmodSync(file, 0o644);
    sqlite(path);
    expect(modes(path)).toEqual(['600', '600', '600']);
    first.close();
  });
});

const POLICY: Policy = {
  projects: { [project.id]: { kinds: ['agent', 'command'], sandboxes: ['docker'] } },
  adapters: ['fake'],
  agent_images: { fake: ['fake-agent'] },
  images: [],
  resources: { cpu: 8, memory_mb: 16_384 },
  egress: [],
  max_wall_s: 7200,
  max_out_bytes: 100_000_000,
  slots: 1,
  keep_idle_ms: 3_600_000,
};

const spaces: Workspaces = { create: () => new MemoryWorkspace(), drop: () => undefined };

/** A node process that can die and come back over the same file; the links always reach the live one. */
function restartable(path: string, clock: VirtualClock) {
  let store = sqlite(path);
  let scope = new ScopedClock(clock);
  let node = new Node(store, scope, new SeededRandom(5));
  let restarts = 0;
  const facade = {
    get jobs() {
      return node.jobs;
    },
    get leases() {
      return node.leases;
    },
    get claims() {
      return node.claims;
    },
    get feed() {
      return node.feed;
    },
    get conduct() {
      return node.conduct;
    },
  } as unknown as Node;
  const storeFacade = { putBlob: (p: string, sha: string, bytes: Uint8Array) => store.putBlob(p, sha, bytes) } as unknown as Store;
  return {
    facade,
    storeFacade,
    get store() {
      return store;
    },
    restart() {
      scope.kill();
      store.close();
      restarts += 1;
      store = sqlite(path);
      scope = new ScopedClock(clock);
      node = new Node(store, scope, new SeededRandom(5 + restarts));
      node.recover();
    },
  };
}

describe('SqliteStore on disk', () => {
  it('a node rebuilt over the same file after recover() finishes a job started before, and its events go on from the same cursor', async () => {
    const clock = new VirtualClock(T0);
    const host = restartable(dbFile(), clock);
    const bridge = new Bridge({ key: project, secrets: project.secrets, link: new DirectProjectLink(host.facade, project.id), donors: [donorKey.id], clock, random: new SeededRandom(9) });
    const runner = new FakeRunner(clock, {
      output: [{ at_ms: 1_000, chunk: 'working\n' }],
      files: [{ name: 'summary.md', content: 'the summary\n' }],
      end: { kind: 'finish', at_ms: 90_000, message: 'Summary written.' },
    });
    const donor = new Donor({
      key: donorKey,
      box: donorKey.box,
      link: new DirectLink(host.facade, host.storeFacade, donorKey.id),
      runner,
      workspaces: spaces,
      policy: POLICY,
      clock,
      random: new SeededRandom(3),
      claimEveryMs: 15_000,
      beatEveryMs: 20_000,
    });
    donor.start();
    const { job_id } = await bridge.start({
      run: { kind: 'agent', instructions: 'Summarise notes.md', adapters: ['fake'] },
      files: [{ path: 'notes.md', bytes: utf8('some notes\n') }],
    });
    await clock.advanceAsync(40_000);
    expect((await bridge.status(job_id)).state).toBe('running');
    const cursorsBefore = host.store.listEvents(project.id, 0).map((event) => event.cursor);

    host.restart();
    expect(host.store.getJob(project.id, job_id)?.state).toBe('running');
    await clock.advanceAsync(120_000);

    const view = await bridge.status(job_id);
    expect(view.state).toBe('done');
    expect(await bridge.result(job_id)).toMatchObject({ status: 'done', message: 'Summary written.', donor: donorKey.id });
    expect((await bridge.getFile(job_id, 'summary.md')).bytes).toEqual(utf8('the summary\n'));
    expect(runner.runs).toHaveLength(1);
    const cursors = host.store.listEvents(project.id, 0).map((event) => event.cursor);
    expect(cursors.slice(0, cursorsBefore.length)).toEqual(cursorsBefore);
    expect(cursors).toEqual(cursors.map((_, index) => index + 1));
    donor.stop();
  });

  it('keeps inputs, donors and claims across a close and an open', () => {
    const path = dbFile();
    const first = sqlite(path);
    first.putBlob(project.id, sha256Hex(utf8('x')), utf8('x'));
    first.putDonor({ donor: donorKey.id, offer: { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: {}, projects: [], free_slots: 1, holding: [], egress: [] }, seen_ms: T0 });
    first.putClaim({ donor: donorKey.id, claim_id: 'c1', lease_id: null, at_ms: T0 });
    first.close();
    const second = sqlite(path);
    expect(second.getBlob(project.id, sha256Hex(utf8('x')))).toEqual(utf8('x'));
    expect(second.listDonors().map((record) => record.donor)).toEqual([donorKey.id]);
    expect(second.getClaim(donorKey.id, 'c1')).toEqual({ donor: donorKey.id, claim_id: 'c1', lease_id: null, at_ms: T0 });
  });

  it('refuses a file made by another schema version rather than guess at it', () => {
    const path = dbFile();
    sqlite(path).close();
    const raw = new DatabaseSync(path);
    raw.exec("UPDATE meta SET value = '99' WHERE name = 'schema'");
    raw.close();
    expect(() => new SqliteStore(path)).toThrow(NectaryError);
  });

  it('refuses a path it cannot open', () => {
    const path = dbFile();
    writeFileSync(path, 'not a database');
    expect(() => new SqliteStore(path)).toThrow();
  });
});
