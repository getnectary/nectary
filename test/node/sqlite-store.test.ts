// What only a store on disk can show: a node rebuilt over the same file, after `recover()`, carries
// on with what the one before had. The suite every store must pass is in store.test.ts.

import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Bridge } from '../../src/bridge/index.ts';
import { Worker, type Policy, type Workspaces } from '../../src/worker/index.ts';
import { Node, SqliteStore, type Store } from '../../src/node/index.ts';
import { DatabaseSync } from 'node:sqlite';
import { NectaryError, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import {
  DirectLink,
  DirectQueenLink,
  FakeRunner,
  MemoryWorkspace,
  newKeyPair,
  ScopedClock,
  SeededRandom,
  T0,
  VirtualClock,
} from '../../src/testkit/index.ts';

const keys = new SeededRandom(1616);
const queen = newKeyPair(keys);
const workerKey = newKeyPair(keys);

/** The tables of a file of version 2. */
const VERSION_2 = `
  CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (
    project TEXT NOT NULL, job_id TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (project, job_id));
  CREATE INDEX IF NOT EXISTS jobs_by_state ON jobs (project, json_extract(data, '$.state'));
  CREATE TABLE IF NOT EXISTS leases (
    lease_id TEXT PRIMARY KEY, project TEXT NOT NULL, job_id TEXT NOT NULL,
    donor TEXT NOT NULL, claim_id TEXT NOT NULL, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS leases_by_job ON leases (project, job_id);
  CREATE INDEX IF NOT EXISTS leases_by_claim ON leases (donor, claim_id);
  CREATE TABLE IF NOT EXISTS claims (
    donor TEXT NOT NULL, claim_id TEXT NOT NULL, data TEXT NOT NULL, at_ms INTEGER NOT NULL,
    PRIMARY KEY (donor, claim_id));
  CREATE INDEX IF NOT EXISTS claims_by_time ON claims (at_ms);
  CREATE TABLE IF NOT EXISTS results (
    lease_id TEXT NOT NULL, seq INTEGER NOT NULL, project TEXT NOT NULL, job_id TEXT NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY (lease_id, seq));
  CREATE INDEX IF NOT EXISTS results_by_job ON results (project, job_id);
  CREATE TABLE IF NOT EXISTS followups (
    project TEXT NOT NULL, job_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (project, job_id, seq));
  CREATE TABLE IF NOT EXISTS stored_blobs (
    project TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, body INTEGER NOT NULL UNIQUE,
    PRIMARY KEY (project, sha256));
  CREATE TABLE IF NOT EXISTS blob_pieces (
    body INTEGER NOT NULL, n INTEGER NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (body, n));
  CREATE TABLE IF NOT EXISTS uploads (
    project TEXT NOT NULL, sha256 TEXT NOT NULL, donor TEXT NOT NULL,
    PRIMARY KEY (project, sha256));
  CREATE TABLE IF NOT EXISTS donors (donor TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS events (
    project TEXT NOT NULL, cursor INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (project, cursor));
`;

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
    sqlite(path).putBlob(queen.id, sha256Hex(utf8('x')), utf8('x'));
    expect(modes(path)).toEqual(['600', '600', '600']);
  });

  it('one that others could read is closed to them when the node opens it', () => {
    const path = dbFile();
    const first = new SqliteStore(path);
    first.putBlob(queen.id, sha256Hex(utf8('x')), utf8('x'));
    for (const file of [path, `${path}-wal`, `${path}-shm`]) chmodSync(file, 0o644);
    sqlite(path);
    expect(modes(path)).toEqual(['600', '600', '600']);
    first.close();
  });
});

const POLICY: Policy = {
  queens: { [queen.id]: { kinds: ['agent', 'command'], sandboxes: ['docker'] } },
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
    const bridge = new Bridge({ key: queen, secrets: queen.secrets, link: new DirectQueenLink(host.facade, queen.id), workers: [workerKey.id], clock, random: new SeededRandom(9) });
    const runner = new FakeRunner(clock, {
      output: [{ at_ms: 1_000, chunk: 'working\n' }],
      files: [{ name: 'summary.md', content: 'the summary\n' }],
      end: { kind: 'finish', at_ms: 90_000, message: 'Summary written.' },
    });
    const worker = new Worker({
      key: workerKey,
      box: workerKey.box,
      link: new DirectLink(host.facade, host.storeFacade, workerKey.id),
      runner,
      workspaces: spaces,
      policy: POLICY,
      clock,
      random: new SeededRandom(3),
      claimEveryMs: 15_000,
      beatEveryMs: 20_000,
    });
    worker.start();
    const { job_id } = await bridge.start({
      run: { kind: 'agent', instructions: 'Summarise notes.md', adapters: ['fake'] },
      files: [{ path: 'notes.md', bytes: utf8('some notes\n') }],
    });
    await clock.advanceAsync(40_000);
    expect((await bridge.status(job_id)).state).toBe('running');
    const cursorsBefore = host.store.listEvents(queen.id, 0).map((event) => event.cursor);

    host.restart();
    expect(host.store.getJob(queen.id, job_id)?.state).toBe('running');
    await clock.advanceAsync(120_000);

    const view = await bridge.status(job_id);
    expect(view.state).toBe('done');
    expect(await bridge.result(job_id)).toMatchObject({ status: 'done', message: 'Summary written.', worker: workerKey.id });
    expect((await bridge.getFile(job_id, 'summary.md')).bytes).toEqual(utf8('the summary\n'));
    expect(runner.runs).toHaveLength(1);
    const cursors = host.store.listEvents(queen.id, 0).map((event) => event.cursor);
    expect(cursors.slice(0, cursorsBefore.length)).toEqual(cursorsBefore);
    expect(cursors).toEqual(cursors.map((_, index) => index + 1));
    worker.stop();
  });

  it('keeps inputs, workers and claims across a close and an open', () => {
    const path = dbFile();
    const first = sqlite(path);
    first.putBlob(queen.id, sha256Hex(utf8('x')), utf8('x'));
    first.putWorker({ worker: workerKey.id, offer: { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: {}, queens: [], free_slots: 1, holding: [], egress: [] }, seen_ms: T0 });
    first.putClaim({ worker: workerKey.id, claim_id: 'c1', lease_id: null, at_ms: T0 });
    first.close();
    const second = sqlite(path);
    expect(second.getBlob(queen.id, sha256Hex(utf8('x')))).toEqual(utf8('x'));
    expect(second.listWorkers().map((record) => record.worker)).toEqual([workerKey.id]);
    expect(second.getClaim(workerKey.id, 'c1')).toEqual({ worker: workerKey.id, claim_id: 'c1', lease_id: null, at_ms: T0 });
  });

  /** What a node of version 2 had: an open job with a lease, its events, a worker it heard, a claim, a file. */
  function ofVersion2(path: string): void {
    const db = new DatabaseSync(path);
    db.exec(VERSION_2);
    const put = (sql: string, ...values: Array<string | number | Uint8Array>) => void db.prepare(sql).run(...values);
    put("INSERT INTO meta VALUES ('schema', '2')");
    const job = { project: queen.id, job_id: 'j1', envelope: { type: 'nectary/job.v2', payload: 'eyJwcm9qZWN0IjoieCJ9', key: queen.id, sig: 's' }, sha256: 'h', state: 'leased', submitted_at_ms: T0, attempts_used: 1, timeline: [] };
    put('INSERT INTO jobs VALUES (?, ?, ?)', queen.id, 'j1', JSON.stringify(job));
    put('INSERT INTO leases VALUES (?, ?, ?, ?, ?, ?)', 'l1', queen.id, 'j1', workerKey.id, 'c1', JSON.stringify({ project: queen.id, lease_id: 'l1', job_id: 'j1', donor: workerKey.id, claim_id: 'c1', pending: [] }));
    put('INSERT INTO claims VALUES (?, ?, ?, ?)', workerKey.id, 'c1', JSON.stringify({ donor: workerKey.id, claim_id: 'c1', lease_id: 'l1', at_ms: T0 }), T0);
    put('INSERT INTO donors VALUES (?, ?)', workerKey.id, JSON.stringify({ donor: workerKey.id, offer: { kinds: ['command'], projects: [queen.id], egress: [] }, seen_ms: T0 }));
    put('INSERT INTO events VALUES (?, ?, ?)', queen.id, 1, JSON.stringify({ kind: 'submitted', cursor: 1, at_ms: T0, job_id: 'j1' }));
    put('INSERT INTO events VALUES (?, ?, ?)', queen.id, 2, JSON.stringify({ kind: 'stalled', donor: workerKey.id, quiet_ms: 5, cursor: 2, at_ms: T0, job_id: 'j1' }));
    put('INSERT INTO stored_blobs VALUES (?, ?, ?, ?)', queen.id, sha256Hex(utf8('x')), 1, 1);
    put('INSERT INTO blob_pieces VALUES (?, ?, ?)', 1, 0, utf8('x'));
    put('INSERT INTO uploads VALUES (?, ?, ?)', queen.id, sha256Hex(utf8('x')), workerKey.id);
    db.close();
  }

  it('takes up a file of version 2, tables and records, and finds it done when it opens it again', () => {
    const path = dbFile();
    ofVersion2(path);
    for (let time = 0; time < 2; time += 1) {
      const store = sqlite(path);
      expect(store.listQueens()).toEqual([queen.id]);
      expect(store.getJob(queen.id, 'j1')).toMatchObject({ queen: queen.id, state: 'leased', envelope: { type: 'nectary/job.v2', payload: 'eyJwcm9qZWN0IjoieCJ9' } });
      expect(store.listJobs(queen.id, ['leased'])).toHaveLength(1);
      expect(store.findLeaseByClaim(workerKey.id, 'c1')).toMatchObject({ queen: queen.id, worker: workerKey.id });
      expect(store.getClaim(workerKey.id, 'c1')).toEqual({ worker: workerKey.id, claim_id: 'c1', lease_id: 'l1', at_ms: T0 });
      expect(store.listWorkers()).toEqual([{ worker: workerKey.id, offer: { kinds: ['command'], queens: [queen.id], egress: [] }, seen_ms: T0 }]);
      expect(store.getBlob(queen.id, sha256Hex(utf8('x')))).toEqual(utf8('x'));
      expect(JSON.stringify([store.getJob(queen.id, 'j1'), store.listEvents(queen.id, 0)])).not.toMatch(/"(project|donor)s?"/);
      store.close();
    }
  });

  it('goes on from a file of version 2 as a node: the job signed by the older names is named and taken out, the cursor of its queen goes on', () => {
    const path = dbFile();
    ofVersion2(path);
    const said: string[] = [];
    const store = sqlite(path);
    new Node(store, new VirtualClock(T0), new SeededRandom(1), { onProblem: (text) => said.push(text) }).recover();
    expect(said).toEqual([expect.stringContaining('job j1 (leased) is of a version this node does not speak: taken out, start it again')]);
    expect(store.getJob(queen.id, 'j1')).toBeNull();
    expect(store.appendEvent(queen.id, { kind: 'submitted', at_ms: T0, job_id: 'j2' }).cursor).toBe(3);
  });

  it('leaves a file of version 2 as it was when it cannot be taken up whole', () => {
    const path = dbFile();
    ofVersion2(path);
    const db = new DatabaseSync(path);
    db.exec("INSERT INTO events VALUES ('k', 1, 'cut')");
    expect(() => new SqliteStore(path)).toThrow();
    expect(db.prepare('SELECT value FROM meta').get()).toEqual({ value: '2' });
    expect(db.prepare('SELECT project FROM jobs').all()).toHaveLength(1);
    db.close();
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
