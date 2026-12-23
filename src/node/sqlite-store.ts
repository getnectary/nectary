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
  DonorRecord,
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

/** Bumped when the tables change; a file of another version is refused, never guessed at. */
export const SQLITE_SCHEMA_VERSION = '2';

type Row = Record<string, unknown>;

export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private inTransaction = false;
  private readonly listeners: ((project: KeyId) => void)[] = [];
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
    this.db.exec(SCHEMA);
    const version = this.row('SELECT value FROM meta WHERE name = ?', 'schema');
    if (version === undefined) this.run('INSERT INTO meta (name, value) VALUES (?, ?)', 'schema', SQLITE_SCHEMA_VERSION);
    else if (version.value === '1') this.splitBlobs();
    else if (version.value !== SQLITE_SCHEMA_VERSION) {
      throw new NectaryError('internal', `${path} has store schema ${String(version.value)}, this node knows ${SQLITE_SCHEMA_VERSION}`);
    }
    // Pieces of uploads the last run of the node did not see the end of.
    this.run('DELETE FROM blob_pieces WHERE body NOT IN (SELECT body FROM stored_blobs)');
    this.nextBody = 1 + Number(this.row('SELECT COALESCE(MAX(body), 0) AS last FROM stored_blobs')?.last ?? 0);
  }

  /** From version 1, where a blob was one row. */
  private splitBlobs(): void {
    this.transaction(() => {
      this.db.exec(`
        INSERT INTO stored_blobs (project, sha256, size, body) SELECT project, sha256, LENGTH(bytes), rowid FROM blobs;
        WITH RECURSIVE part (body, n, size) AS (
          SELECT rowid, 0, LENGTH(bytes) FROM blobs WHERE LENGTH(bytes) > 0
          UNION ALL SELECT body, n + 1, size FROM part WHERE (n + 1) * ${PIECE_BYTES} < size)
        INSERT INTO blob_pieces (body, n, bytes)
          SELECT part.body, part.n, substr(blobs.bytes, 1 + part.n * ${PIECE_BYTES}, ${PIECE_BYTES}) FROM part JOIN blobs ON blobs.rowid = part.body;
        DROP TABLE blobs;`);
      this.run('UPDATE meta SET value = ? WHERE name = ?', SQLITE_SCHEMA_VERSION, 'schema');
    });
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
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
      const projects = [...this.unannounced];
      this.unannounced = new Set();
      if (committed) for (const project of projects) this.announce(project);
    }
  }

  onEvents(listener: (project: KeyId) => void): void {
    this.listeners.push(listener);
  }

  private announce(project: KeyId): void {
    for (const listener of this.listeners) listener(project);
  }

  // ---- jobs ------------------------------------------------------------------------------------

  putJob(job: JobRecord): void {
    this.run(
      'INSERT INTO jobs (project, job_id, data) VALUES (?, ?, ?) ON CONFLICT (project, job_id) DO UPDATE SET data = excluded.data',
      job.project,
      job.job_id,
      JSON.stringify(job),
    );
  }

  getJob(project: KeyId, jobId: string): JobRecord | null {
    return this.one<JobRecord>('SELECT data FROM jobs WHERE project = ? AND job_id = ?', project, jobId);
  }

  listJobs(project: KeyId, states?: readonly JobState[]): JobRecord[] {
    if (states !== undefined) {
      const marks = states.map(() => '?').join(', ');
      return this.many<JobRecord>(`SELECT data FROM jobs WHERE project = ? AND json_extract(data, '$.state') IN (${marks}) ORDER BY rowid`, project, ...states);
    }
    return this.many<JobRecord>('SELECT data FROM jobs WHERE project = ? ORDER BY rowid', project);
  }

  countJobs(project: KeyId, states?: readonly JobState[]): number {
    if (states === undefined) return Number(this.row('SELECT COUNT(*) AS jobs FROM jobs WHERE project = ?', project)?.jobs ?? 0);
    const marks = states.map(() => '?').join(', ');
    return Number(this.row(`SELECT COUNT(*) AS jobs FROM jobs WHERE project = ? AND json_extract(data, '$.state') IN (${marks})`, project, ...states)?.jobs ?? 0);
  }

  listProjects(): KeyId[] {
    return this.rows('SELECT project FROM jobs GROUP BY project ORDER BY MIN(rowid)').map((row) => String(row.project));
  }

  deleteJob(project: KeyId, jobId: string): void {
    this.transaction(() => {
      this.run('DELETE FROM jobs WHERE project = ? AND job_id = ?', project, jobId);
      this.run('DELETE FROM leases WHERE project = ? AND job_id = ?', project, jobId);
      this.run('DELETE FROM results WHERE project = ? AND job_id = ?', project, jobId);
      this.run('DELETE FROM followups WHERE project = ? AND job_id = ?', project, jobId);
      this.run(
        `DELETE FROM events WHERE project = ? AND json_extract(data, '$.job_id') = ?
           AND cursor < (SELECT MAX(cursor) FROM events WHERE project = ?)`,
        project,
        jobId,
        project,
      );
    });
  }

  // ---- leases and claims -------------------------------------------------------------------------

  putLease(lease: LeaseRecord): void {
    this.run(
      `INSERT INTO leases (lease_id, project, job_id, donor, claim_id, data) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (lease_id) DO UPDATE SET project = excluded.project, job_id = excluded.job_id,
         donor = excluded.donor, claim_id = excluded.claim_id, data = excluded.data`,
      lease.lease_id,
      lease.project,
      lease.job_id,
      lease.donor,
      lease.claim_id,
      JSON.stringify(lease),
    );
  }

  getLease(leaseId: string): LeaseRecord | null {
    return this.one<LeaseRecord>('SELECT data FROM leases WHERE lease_id = ?', leaseId);
  }

  findLeaseByClaim(donor: KeyId, claimId: string): LeaseRecord | null {
    return this.one<LeaseRecord>('SELECT data FROM leases WHERE donor = ? AND claim_id = ? ORDER BY rowid LIMIT 1', donor, claimId);
  }

  listLeases(project: KeyId, jobId: string): LeaseRecord[] {
    return this.many<LeaseRecord>('SELECT data FROM leases WHERE project = ? AND job_id = ? ORDER BY rowid', project, jobId);
  }

  putClaim(claim: ClaimRecord): ClaimRecord {
    this.run(
      'INSERT INTO claims (donor, claim_id, data, at_ms) VALUES (?, ?, ?, ?) ON CONFLICT (donor, claim_id) DO NOTHING',
      claim.donor,
      claim.claim_id,
      JSON.stringify(claim),
      claim.at_ms,
    );
    return this.getClaim(claim.donor, claim.claim_id)!;
  }

  getClaim(donor: KeyId, claimId: string): ClaimRecord | null {
    return this.one<ClaimRecord>('SELECT data FROM claims WHERE donor = ? AND claim_id = ?', donor, claimId);
  }

  pruneClaims(beforeMs: number): void {
    this.run('DELETE FROM claims WHERE at_ms < ?', beforeMs);
  }

  // ---- results and follow-ups --------------------------------------------------------------------

  putResult(result: ResultRecord): ResultRecord {
    this.run(
      'INSERT INTO results (lease_id, seq, project, job_id, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (lease_id, seq) DO NOTHING',
      result.lease_id,
      result.seq,
      result.project,
      result.job_id,
      JSON.stringify(result),
    );
    return this.one<ResultRecord>('SELECT data FROM results WHERE lease_id = ? AND seq = ?', result.lease_id, result.seq)!;
  }

  listResults(project: KeyId, jobId: string): ResultRecord[] {
    return this.many<ResultRecord>('SELECT data FROM results WHERE project = ? AND job_id = ? ORDER BY rowid', project, jobId);
  }

  deleteResults(project: KeyId, jobId: string): void {
    this.run('DELETE FROM results WHERE project = ? AND job_id = ?', project, jobId);
  }

  putFollowup(followup: FollowupRecord): FollowupRecord {
    this.run(
      'INSERT INTO followups (project, job_id, seq, data) VALUES (?, ?, ?, ?) ON CONFLICT (project, job_id, seq) DO NOTHING',
      followup.project,
      followup.job_id,
      followup.seq,
      JSON.stringify(followup),
    );
    return this.one<FollowupRecord>(
      'SELECT data FROM followups WHERE project = ? AND job_id = ? AND seq = ?',
      followup.project,
      followup.job_id,
      followup.seq,
    )!;
  }

  listFollowups(project: KeyId, jobId: string): FollowupRecord[] {
    return this.many<FollowupRecord>('SELECT data FROM followups WHERE project = ? AND job_id = ? ORDER BY seq', project, jobId);
  }

  // ---- blobs -----------------------------------------------------------------------------------

  putBlob(project: KeyId, sha256: string, bytes: Uint8Array): void {
    this.transaction(() => {
      const writer = this.newBlob(project);
      writer.write(bytes);
      writer.finish(sha256);
    });
  }

  getBlob(project: KeyId, sha256: string): Uint8Array | null {
    const blob = this.openBlob(project, sha256);
    return blob === null ? null : joined(blob);
  }

  newBlob(project: KeyId): BlobWriter {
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
        if (this.stored(project, sha256) !== null) return drop();
        this.run('INSERT INTO stored_blobs (project, sha256, size, body) VALUES (?, ?, ?, ?)', project, sha256, size, body);
      },
      drop,
    };
  }

  openBlob(project: KeyId, sha256: string): Pieces | null {
    const stored = this.stored(project, sha256);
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

  private stored(project: KeyId, sha256: string): { size: number; body: number } | null {
    const row = this.row('SELECT size, body FROM stored_blobs WHERE project = ? AND sha256 = ?', project, sha256);
    return row === undefined ? null : { size: Number(row.size), body: Number(row.body) };
  }

  deleteBlob(project: KeyId, sha256: string): void {
    this.transaction(() => {
      this.run('DELETE FROM blob_pieces WHERE body IN (SELECT body FROM stored_blobs WHERE project = ? AND sha256 = ?)', project, sha256);
      this.run('DELETE FROM stored_blobs WHERE project = ? AND sha256 = ?', project, sha256);
      this.settleBlobs(project, [sha256]);
    });
  }

  putUpload(project: KeyId, sha256: string, donor: KeyId): void {
    this.run('INSERT INTO uploads (project, sha256, donor) VALUES (?, ?, ?) ON CONFLICT (project, sha256) DO UPDATE SET donor = excluded.donor', project, sha256, donor);
  }

  settleBlobs(project: KeyId, sha256s: string[]): void {
    for (const sha256 of sha256s) this.run('DELETE FROM uploads WHERE project = ? AND sha256 = ?', project, sha256);
  }

  listUploads(project: KeyId, donor?: KeyId): Array<{ sha256: string; size: number }> {
    const sql = 'SELECT u.sha256, b.size FROM uploads u JOIN stored_blobs b ON b.project = u.project AND b.sha256 = u.sha256 WHERE u.project = ?';
    const rows = donor === undefined ? this.rows(sql, project) : this.rows(`${sql} AND u.donor = ?`, project, donor);
    return rows.map((row) => ({ sha256: String(row.sha256), size: Number(row.size) }));
  }

  blobBytes(project: KeyId): number {
    return Number(this.row('SELECT COALESCE(SUM(size), 0) AS total FROM stored_blobs WHERE project = ?', project)?.total ?? 0);
  }

  allBlobBytes(): number {
    return Number(this.row('SELECT COALESCE(SUM(size), 0) AS total FROM stored_blobs')?.total ?? 0);
  }

  listBlobs(): Array<{ project: KeyId; sha256: string }> {
    return this.rows('SELECT project, sha256 FROM stored_blobs').map((row) => ({ project: String(row.project), sha256: String(row.sha256) }));
  }

  // ---- donors ----------------------------------------------------------------------------------

  putDonor(donor: DonorRecord): void {
    this.run('INSERT INTO donors (donor, data) VALUES (?, ?) ON CONFLICT (donor) DO UPDATE SET data = excluded.data', donor.donor, JSON.stringify(donor));
  }

  getDonor(donor: KeyId): DonorRecord | null {
    return this.one<DonorRecord>('SELECT data FROM donors WHERE donor = ?', donor);
  }

  listDonors(): DonorRecord[] {
    return this.many<DonorRecord>('SELECT data FROM donors ORDER BY rowid');
  }

  // ---- events ----------------------------------------------------------------------------------

  appendEvent(project: KeyId, event: NewEvent): NodeEvent {
    const stored = this.transaction(() => {
      const last = this.row('SELECT MAX(cursor) AS cursor FROM events WHERE project = ?', project);
      const cursor = Number(last?.cursor ?? 0) + 1;
      const record = { ...event, cursor } as NodeEvent;
      this.run('INSERT INTO events (project, cursor, data) VALUES (?, ?, ?)', project, cursor, JSON.stringify(record));
      this.unannounced.add(project);
      return record;
    });
    return JSON.parse(JSON.stringify(stored)) as NodeEvent;
  }

  listEvents(project: KeyId, afterCursor: number): NodeEvent[] {
    return this.many<NodeEvent>('SELECT data FROM events WHERE project = ? AND cursor > ? ORDER BY cursor', project, afterCursor);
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
