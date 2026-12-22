// The node's store in one SQLite file, through `node:sqlite` (built into Node: no dependency). A
// node rebuilt over the same file after `recover()` carries on where the last one stopped.
//
// Each record is a JSON column next to the columns it is looked up by; the store decides nothing,
// as with `MemoryStore`. Rows are updated in place (`ON CONFLICT DO UPDATE`), so their rowid, and
// with it the order things first arrived, never changes. Blobs are rows too: one file to copy, to
// back up, to move. `transaction` is a real SQL transaction.

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { NectaryError, sha256Hex, type JobState, type KeyId } from '../protocol/index.ts';
import type {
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
  CREATE TABLE IF NOT EXISTS blobs (
    project TEXT NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (project, sha256));
  CREATE TABLE IF NOT EXISTS uploads (
    project TEXT NOT NULL, sha256 TEXT NOT NULL, donor TEXT NOT NULL,
    PRIMARY KEY (project, sha256));
  CREATE TABLE IF NOT EXISTS donors (donor TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS events (
    project TEXT NOT NULL, cursor INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (project, cursor));
`;

/** Bumped when the tables change; a file of another version is refused, never guessed at. */
export const SQLITE_SCHEMA_VERSION = '1';

type Row = Record<string, unknown>;

export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private inTransaction = false;
  private readonly listeners: ((project: KeyId) => void)[] = [];
  private unannounced = new Set<KeyId>();

  /** `path` is a file, made if missing, or `:memory:`. */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    const version = this.row('SELECT value FROM meta WHERE name = ?', 'schema');
    if (version === undefined) this.run('INSERT INTO meta (name, value) VALUES (?, ?)', 'schema', SQLITE_SCHEMA_VERSION);
    else if (version.value !== SQLITE_SCHEMA_VERSION) {
      throw new NectaryError('internal', `${path} has store schema ${String(version.value)}, this node knows ${SQLITE_SCHEMA_VERSION}`);
    }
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
    if (sha256Hex(bytes) !== sha256) {
      throw new NectaryError('hash_mismatch', 'blob bytes do not match their SHA-256', { details: { sha256 } });
    }
    this.run('INSERT INTO blobs (project, sha256, bytes) VALUES (?, ?, ?) ON CONFLICT (project, sha256) DO NOTHING', project, sha256, bytes);
  }

  getBlob(project: KeyId, sha256: string): Uint8Array | null {
    const row = this.row('SELECT bytes FROM blobs WHERE project = ? AND sha256 = ?', project, sha256);
    return row === undefined ? null : new Uint8Array(row.bytes as Uint8Array);
  }

  deleteBlob(project: KeyId, sha256: string): void {
    this.transaction(() => {
      this.run('DELETE FROM blobs WHERE project = ? AND sha256 = ?', project, sha256);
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
    const sql = 'SELECT u.sha256, LENGTH(b.bytes) AS size FROM uploads u JOIN blobs b ON b.project = u.project AND b.sha256 = u.sha256 WHERE u.project = ?';
    const rows = donor === undefined ? this.rows(sql, project) : this.rows(`${sql} AND u.donor = ?`, project, donor);
    return rows.map((row) => ({ sha256: String(row.sha256), size: Number(row.size) }));
  }

  blobBytes(project: KeyId): number {
    return Number(this.row('SELECT COALESCE(SUM(LENGTH(bytes)), 0) AS total FROM blobs WHERE project = ?', project)?.total ?? 0);
  }

  listBlobs(): Array<{ project: KeyId; sha256: string }> {
    return this.rows('SELECT project, sha256 FROM blobs').map((row) => ({ project: String(row.project), sha256: String(row.sha256) }));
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
