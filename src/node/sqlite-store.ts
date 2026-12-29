// The node's store in one SQLite file, through `node:sqlite` (built into Node: no dependency). A
// node rebuilt over the same file after `recover()` carries on where the last one stopped.
//
// Each record is a JSON column next to the columns it is looked up by; the store decides nothing,
// as with `MemoryStore`. Rows are updated in place (`ON CONFLICT DO UPDATE`), so their rowid, and
// with it the order things first arrived, never changes. Blobs are rows too, a piece in each: one
// file to copy, to back up, to move, and no blob is ever whole in memory. `transaction` is a real
// SQL transaction.

import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, openSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { NectaryError, type JobState, type KeyId } from '../protocol/index.ts';
import { joined, PIECE_BYTES, piecesOf, type Pieces } from './blob.ts';
import type {
  BlobWriter,
  ClaimRecord,
  WorkerRecord,
  FollowupRecord,
  JobRecord,
  LeaseRecord,
  NewEvent,
  NodeEvent,
  ResultRecord,
  Store,
} from './store.ts';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (
    queen TEXT NOT NULL, job_id TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (queen, job_id));
  CREATE INDEX IF NOT EXISTS jobs_by_state ON jobs (queen, json_extract(data, '$.state'));
  CREATE TABLE IF NOT EXISTS leases (
    lease_id TEXT PRIMARY KEY, queen TEXT NOT NULL, job_id TEXT NOT NULL,
    worker TEXT NOT NULL, claim_id TEXT NOT NULL, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS leases_by_job ON leases (queen, job_id);
  CREATE INDEX IF NOT EXISTS leases_by_claim ON leases (worker, claim_id);
  CREATE TABLE IF NOT EXISTS claims (
    worker TEXT NOT NULL, claim_id TEXT NOT NULL, data TEXT NOT NULL, at_ms INTEGER NOT NULL,
    PRIMARY KEY (worker, claim_id));
  CREATE INDEX IF NOT EXISTS claims_by_time ON claims (at_ms);
  CREATE TABLE IF NOT EXISTS results (
    lease_id TEXT NOT NULL, seq INTEGER NOT NULL, queen TEXT NOT NULL, job_id TEXT NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY (lease_id, seq));
  CREATE INDEX IF NOT EXISTS results_by_job ON results (queen, job_id);
  CREATE TABLE IF NOT EXISTS followups (
    queen TEXT NOT NULL, job_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (queen, job_id, seq));
  CREATE TABLE IF NOT EXISTS stored_blobs (
    queen TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, body INTEGER NOT NULL UNIQUE,
    PRIMARY KEY (queen, sha256));
  CREATE TABLE IF NOT EXISTS blob_pieces (
    body INTEGER NOT NULL, n INTEGER NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (body, n));
  CREATE TABLE IF NOT EXISTS uploads (
    queen TEXT NOT NULL, sha256 TEXT NOT NULL, worker TEXT NOT NULL,
    PRIMARY KEY (queen, sha256));
  CREATE TABLE IF NOT EXISTS workers (worker TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS events (
    queen TEXT NOT NULL, cursor INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (queen, cursor));
`;

/** Bumped when the tables change; a file of another version is refused, never guessed at. */
export const SQLITE_SCHEMA_VERSION = '3';

type Row = Record<string, unknown>;

/** The columns and fields of versions 1 and 2, and what they are called since. */
const WORDS: Record<string, string> = { project: 'queen', projects: 'queens', donor: 'worker', donors: 'workers' };

function renamed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(renamed);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [WORDS[name] ?? name, renamed(one)]));
}

export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private inTransaction = false;
  private readonly listeners: ((queen: KeyId) => void)[] = [];
  private unannounced = new Set<KeyId>();
  /** Names the pieces of the next blob. */
  private nextBody: number;

  /** `path` is a file, made if missing, or `:memory:`. */
  constructor(path: string) {
    if (path !== ':memory:') {
      // Every job, key id and blob of the node is in it: for its owner only, whatever the folder lets others do.
      // SQLite gives the files it makes beside it the mode of this one.
      closeSync(openSync(path, 'a', 0o600));
      for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
    }
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    const version = this.version();
    if (version !== null && !['1', '2', SQLITE_SCHEMA_VERSION].includes(version)) {
      throw new NectaryError('internal', `${path} has store schema ${version}, this node knows ${SQLITE_SCHEMA_VERSION}`);
    }
    // All of it or none: a node stopped half way finds the file as it was.
    this.whole(() => {
      if (version === '1' || version === '2') this.renameWords();
      this.db.exec(SCHEMA);
      if (version === '1') this.splitBlobs();
      this.run('INSERT INTO meta (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value', 'schema', SQLITE_SCHEMA_VERSION);
    });
    // Pieces of uploads the last run of the node did not see the end of.
    this.run('DELETE FROM blob_pieces WHERE body NOT IN (SELECT body FROM stored_blobs)');
    this.nextBody = 1 + Number(this.row('SELECT COALESCE(MAX(body), 0) AS last FROM stored_blobs')?.last ?? 0);
  }

  /** Null for a file just made. */
  private version(): string | null {
    if (this.row("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'") === undefined) return null;
    const row = this.row('SELECT value FROM meta WHERE name = ?', 'schema');
    return row === undefined ? null : String(row.value);
  }

  /** To version 3, where the tables, their columns and the records say `queen` and `worker`. */
  private renameWords(): void {
    const tables = this.rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => String(row.name));
    for (const table of tables) {
      const columns = this.rows(`PRAGMA table_info("${table}")`).map((row) => String(row.name));
      for (const column of columns) {
        const now = WORDS[column];
        if (now !== undefined) this.db.exec(`ALTER TABLE "${table}" RENAME COLUMN "${column}" TO "${now}"`);
      }
      if (columns.includes('data')) {
        const update = this.db.prepare(`UPDATE "${table}" SET data = ? WHERE rowid = ?`);
        for (const row of this.rows(`SELECT rowid AS at FROM "${table}"`)) {
          const { data } = this.db.prepare(`SELECT data FROM "${table}" WHERE rowid = ?`).get(Number(row.at)) as Row;
          update.run(JSON.stringify(renamed(JSON.parse(String(data)))), Number(row.at));
        }
      }
    }
    if (tables.includes('donors')) this.db.exec('ALTER TABLE donors RENAME TO workers');
  }

  /** From version 1, where a blob was one row. */
  private splitBlobs(): void {
    this.db.exec(`
      INSERT INTO stored_blobs (queen, sha256, size, body) SELECT queen, sha256, LENGTH(bytes), rowid FROM blobs;
      WITH RECURSIVE part (body, n, size) AS (
        SELECT rowid, 0, LENGTH(bytes) FROM blobs WHERE LENGTH(bytes) > 0
        UNION ALL SELECT body, n + 1, size FROM part WHERE (n + 1) * ${PIECE_BYTES} < size)
      INSERT INTO blob_pieces (body, n, bytes)
        SELECT part.body, part.n, substr(blobs.bytes, 1 + part.n * ${PIECE_BYTES}, ${PIECE_BYTES}) FROM part JOIN blobs ON blobs.rowid = part.body;
      DROP TABLE blobs;`);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    return this.whole(fn);
  }

  private whole<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    let committed = false;
    try {
      const value = fn();
      this.db.exec('COMMIT');
      committed = true;
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.inTransaction = false;
      const queens = [...this.unannounced];
      this.unannounced = new Set();
      if (committed) for (const queen of queens) this.announce(queen);
    }
  }

  onEvents(listener: (queen: KeyId) => void): void {
    this.listeners.push(listener);
  }

  private announce(queen: KeyId): void {
    for (const listener of this.listeners) listener(queen);
  }

  // ---- jobs ------------------------------------------------------------------------------------

  putJob(job: JobRecord): void {
    this.run(
      'INSERT INTO jobs (queen, job_id, data) VALUES (?, ?, ?) ON CONFLICT (queen, job_id) DO UPDATE SET data = excluded.data',
      job.queen,
      job.job_id,
      JSON.stringify(job),
    );
  }

  getJob(queen: KeyId, jobId: string): JobRecord | null {
    return this.one<JobRecord>('SELECT data FROM jobs WHERE queen = ? AND job_id = ?', queen, jobId);
  }

  listJobs(queen: KeyId, states?: readonly JobState[]): JobRecord[] {
    if (states !== undefined) {
      const marks = states.map(() => '?').join(', ');
      return this.many<JobRecord>(`SELECT data FROM jobs WHERE queen = ? AND json_extract(data, '$.state') IN (${marks}) ORDER BY rowid`, queen, ...states);
    }
    return this.many<JobRecord>('SELECT data FROM jobs WHERE queen = ? ORDER BY rowid', queen);
  }

  countJobs(queen: KeyId, states?: readonly JobState[]): number {
    if (states === undefined) return Number(this.row('SELECT COUNT(*) AS jobs FROM jobs WHERE queen = ?', queen)?.jobs ?? 0);
    const marks = states.map(() => '?').join(', ');
    return Number(this.row(`SELECT COUNT(*) AS jobs FROM jobs WHERE queen = ? AND json_extract(data, '$.state') IN (${marks})`, queen, ...states)?.jobs ?? 0);
  }

  listQueens(): KeyId[] {
    return this.rows('SELECT queen FROM jobs GROUP BY queen ORDER BY MIN(rowid)').map((row) => String(row.queen));
  }

  deleteJob(queen: KeyId, jobId: string): void {
    this.transaction(() => {
      this.run('DELETE FROM jobs WHERE queen = ? AND job_id = ?', queen, jobId);
      this.run('DELETE FROM leases WHERE queen = ? AND job_id = ?', queen, jobId);
      this.run('DELETE FROM results WHERE queen = ? AND job_id = ?', queen, jobId);
      this.run('DELETE FROM followups WHERE queen = ? AND job_id = ?', queen, jobId);
      this.run(
        `DELETE FROM events WHERE queen = ? AND json_extract(data, '$.job_id') = ?
           AND cursor < (SELECT MAX(cursor) FROM events WHERE queen = ?)`,
        queen,
        jobId,
        queen,
      );
    });
  }

  // ---- leases and claims -------------------------------------------------------------------------

  putLease(lease: LeaseRecord): void {
    this.run(
      `INSERT INTO leases (lease_id, queen, job_id, worker, claim_id, data) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (lease_id) DO UPDATE SET queen = excluded.queen, job_id = excluded.job_id,
         worker = excluded.worker, claim_id = excluded.claim_id, data = excluded.data`,
      lease.lease_id,
      lease.queen,
      lease.job_id,
      lease.worker,
      lease.claim_id,
      JSON.stringify(lease),
    );
  }

  getLease(leaseId: string): LeaseRecord | null {
    return this.one<LeaseRecord>('SELECT data FROM leases WHERE lease_id = ?', leaseId);
  }

  findLeaseByClaim(worker: KeyId, claimId: string): LeaseRecord | null {
    return this.one<LeaseRecord>('SELECT data FROM leases WHERE worker = ? AND claim_id = ? ORDER BY rowid LIMIT 1', worker, claimId);
  }

  listLeases(queen: KeyId, jobId: string): LeaseRecord[] {
    return this.many<LeaseRecord>('SELECT data FROM leases WHERE queen = ? AND job_id = ? ORDER BY rowid', queen, jobId);
  }

  putClaim(claim: ClaimRecord): ClaimRecord {
    this.run(
      'INSERT INTO claims (worker, claim_id, data, at_ms) VALUES (?, ?, ?, ?) ON CONFLICT (worker, claim_id) DO NOTHING',
      claim.worker,
      claim.claim_id,
      JSON.stringify(claim),
      claim.at_ms,
    );
    return this.getClaim(claim.worker, claim.claim_id)!;
  }

  getClaim(worker: KeyId, claimId: string): ClaimRecord | null {
    return this.one<ClaimRecord>('SELECT data FROM claims WHERE worker = ? AND claim_id = ?', worker, claimId);
  }

  pruneClaims(beforeMs: number): void {
    this.run('DELETE FROM claims WHERE at_ms < ?', beforeMs);
  }

  // ---- results and follow-ups --------------------------------------------------------------------

  putResult(result: ResultRecord): ResultRecord {
    this.run(
      'INSERT INTO results (lease_id, seq, queen, job_id, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (lease_id, seq) DO NOTHING',
      result.lease_id,
      result.seq,
      result.queen,
      result.job_id,
      JSON.stringify(result),
    );
    return this.one<ResultRecord>('SELECT data FROM results WHERE lease_id = ? AND seq = ?', result.lease_id, result.seq)!;
  }

  listResults(queen: KeyId, jobId: string): ResultRecord[] {
    return this.many<ResultRecord>('SELECT data FROM results WHERE queen = ? AND job_id = ? ORDER BY rowid', queen, jobId);
  }

  deleteResults(queen: KeyId, jobId: string): void {
    this.run('DELETE FROM results WHERE queen = ? AND job_id = ?', queen, jobId);
  }

  putFollowup(followup: FollowupRecord): FollowupRecord {
    this.run(
      'INSERT INTO followups (queen, job_id, seq, data) VALUES (?, ?, ?, ?) ON CONFLICT (queen, job_id, seq) DO NOTHING',
      followup.queen,
      followup.job_id,
      followup.seq,
      JSON.stringify(followup),
    );
    return this.one<FollowupRecord>(
      'SELECT data FROM followups WHERE queen = ? AND job_id = ? AND seq = ?',
      followup.queen,
      followup.job_id,
      followup.seq,
    )!;
  }

  listFollowups(queen: KeyId, jobId: string): FollowupRecord[] {
    return this.many<FollowupRecord>('SELECT data FROM followups WHERE queen = ? AND job_id = ? ORDER BY seq', queen, jobId);
  }

  // ---- blobs -----------------------------------------------------------------------------------

  putBlob(queen: KeyId, sha256: string, bytes: Uint8Array): void {
    this.transaction(() => {
      const writer = this.newBlob(queen);
      writer.write(bytes);
      writer.finish(sha256);
    });
  }

  getBlob(queen: KeyId, sha256: string): Uint8Array | null {
    const blob = this.openBlob(queen, sha256);
    return blob === null ? null : joined(blob);
  }

  newBlob(queen: KeyId): BlobWriter {
    const body = this.nextBody;
    this.nextBody += 1;
    const hash = createHash('sha256');
    let n = 0;
    let size = 0;
    // Asks what is stored, not what `finish` did: the transaction it ran in may have been undone.
    const drop = (): void => this.run('DELETE FROM blob_pieces WHERE body = ? AND body NOT IN (SELECT body FROM stored_blobs)', body);
    return {
      write: (bytes) => {
        hash.update(bytes);
        for (const piece of piecesOf(bytes)) this.run('INSERT INTO blob_pieces (body, n, bytes) VALUES (?, ?, ?)', body, n++, piece);
        size += bytes.length;
      },
      finish: (sha256) => {
        if (hash.digest('hex') !== sha256) {
          drop();
          throw new NectaryError('hash_mismatch', 'blob bytes do not match their SHA-256', { details: { sha256 } });
        }
        if (this.stored(queen, sha256) !== null) return drop();
        this.run('INSERT INTO stored_blobs (queen, sha256, size, body) VALUES (?, ?, ?, ?)', queen, sha256, size, body);
      },
      drop,
    };
  }

  openBlob(queen: KeyId, sha256: string): Pieces | null {
    const stored = this.stored(queen, sha256);
    if (stored === null) return null;
    const store = this;
    return {
      size: stored.size,
      *read() {
        for (let n = 0, left = stored.size; left > 0; n += 1) {
          const row = store.row('SELECT bytes FROM blob_pieces WHERE body = ? AND n = ?', stored.body, n);
          // Deleted while it was read: its job was closed.
          if (row === undefined) throw new NectaryError('not_found', 'the blob is gone', { details: { sha256 } });
          const piece = new Uint8Array(row.bytes as Uint8Array);
          left -= piece.length;
          yield piece;
        }
      },
    };
  }

  private stored(queen: KeyId, sha256: string): { size: number; body: number } | null {
    const row = this.row('SELECT size, body FROM stored_blobs WHERE queen = ? AND sha256 = ?', queen, sha256);
    return row === undefined ? null : { size: Number(row.size), body: Number(row.body) };
  }

  deleteBlob(queen: KeyId, sha256: string): void {
    this.transaction(() => {
      this.run('DELETE FROM blob_pieces WHERE body IN (SELECT body FROM stored_blobs WHERE queen = ? AND sha256 = ?)', queen, sha256);
      this.run('DELETE FROM stored_blobs WHERE queen = ? AND sha256 = ?', queen, sha256);
      this.settleBlobs(queen, [sha256]);
    });
  }

  putUpload(queen: KeyId, sha256: string, worker: KeyId): void {
    this.run('INSERT INTO uploads (queen, sha256, worker) VALUES (?, ?, ?) ON CONFLICT (queen, sha256) DO UPDATE SET worker = excluded.worker', queen, sha256, worker);
  }

  settleBlobs(queen: KeyId, sha256s: string[]): void {
    for (const sha256 of sha256s) this.run('DELETE FROM uploads WHERE queen = ? AND sha256 = ?', queen, sha256);
  }

  listUploads(queen: KeyId, worker?: KeyId): Array<{ sha256: string; size: number }> {
    const sql = 'SELECT u.sha256, b.size FROM uploads u JOIN stored_blobs b ON b.queen = u.queen AND b.sha256 = u.sha256 WHERE u.queen = ?';
    const rows = worker === undefined ? this.rows(sql, queen) : this.rows(`${sql} AND u.worker = ?`, queen, worker);
    return rows.map((row) => ({ sha256: String(row.sha256), size: Number(row.size) }));
  }

  blobBytes(queen: KeyId): number {
    return Number(this.row('SELECT COALESCE(SUM(size), 0) AS total FROM stored_blobs WHERE queen = ?', queen)?.total ?? 0);
  }

  allBlobBytes(): number {
    return Number(this.row('SELECT COALESCE(SUM(size), 0) AS total FROM stored_blobs')?.total ?? 0);
  }

  listBlobs(): Array<{ queen: KeyId; sha256: string }> {
    return this.rows('SELECT queen, sha256 FROM stored_blobs').map((row) => ({ queen: String(row.queen), sha256: String(row.sha256) }));
  }

  // ---- workers ----------------------------------------------------------------------------------

  putWorker(worker: WorkerRecord): void {
    this.run('INSERT INTO workers (worker, data) VALUES (?, ?) ON CONFLICT (worker) DO UPDATE SET data = excluded.data', worker.worker, JSON.stringify(worker));
  }

  getWorker(worker: KeyId): WorkerRecord | null {
    return this.one<WorkerRecord>('SELECT data FROM workers WHERE worker = ?', worker);
  }

  listWorkers(): WorkerRecord[] {
    return this.many<WorkerRecord>('SELECT data FROM workers ORDER BY rowid');
  }

  // ---- events ----------------------------------------------------------------------------------

  appendEvent(queen: KeyId, event: NewEvent): NodeEvent {
    const stored = this.transaction(() => {
      const last = this.row('SELECT MAX(cursor) AS cursor FROM events WHERE queen = ?', queen);
      const cursor = Number(last?.cursor ?? 0) + 1;
      const record = { ...event, cursor } as NodeEvent;
      this.run('INSERT INTO events (queen, cursor, data) VALUES (?, ?, ?)', queen, cursor, JSON.stringify(record));
      this.unannounced.add(queen);
      return record;
    });
    return JSON.parse(JSON.stringify(stored)) as NodeEvent;
  }

  listEvents(queen: KeyId, afterCursor: number): NodeEvent[] {
    return this.many<NodeEvent>('SELECT data FROM events WHERE queen = ? AND cursor > ? ORDER BY cursor', queen, afterCursor);
  }

  // ---- plumbing --------------------------------------------------------------------------------

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (statement === undefined) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private run(sql: string, ...params: Array<string | number | Uint8Array>): void {
    this.statement(sql).run(...params);
  }

  private row(sql: string, ...params: Array<string | number>): Row | undefined {
    return this.statement(sql).get(...params) as Row | undefined;
  }

  private rows(sql: string, ...params: Array<string | number>): Row[] {
    return this.statement(sql).all(...params) as Row[];
  }

  private one<T>(sql: string, ...params: Array<string | number>): T | null {
    const row = this.row(sql, ...params);
    return row === undefined ? null : (JSON.parse(String(row.data)) as T);
  }

  private many<T>(sql: string, ...params: Array<string | number>): T[] {
    return this.rows(sql, ...params).map((row) => JSON.parse(String(row.data)) as T);
  }
}
