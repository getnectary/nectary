import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { NoReply } from '../../src/donor/index.ts';
import { gather, joined, MemoryStore, Node, NodeServer, PIECE_BYTES, SqliteStore, type Pieces, type Store } from '../../src/node/index.ts';
import { NectaryError, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { newKeyPair, SeededRandom, T0, VirtualClock } from '../../src/testkit/index.ts';

const keys = new SeededRandom(60);
const project = newKeyPair(keys);
const big = new SeededRandom(61).bytes(2 * PIECE_BYTES + 17);
const bigSha = sha256Hex(big);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function dbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-blob-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'node.db');
}

function sqlite(path: string): SqliteStore {
  const store = new SqliteStore(path);
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // Closed by the test.
    }
  });
  return store;
}

/** How many pieces the file holds, whoever they belong to. */
function piecesIn(path: string): number {
  const db = new DatabaseSync(path);
  try {
    return Number((db.prepare('SELECT COUNT(*) AS n FROM blob_pieces').get() as { n: number }).n);
  } finally {
    db.close();
  }
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (error) {
    if (error instanceof NectaryError) return error.code;
    throw error;
  }
}

async function codeOfCall(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof NectaryError ? error.code : error instanceof NoReply ? 'no_reply' : String(error);
  }
}

describe.each(['memory', 'sqlite'] as const)('a blob that comes in pieces (%s store)', (kind) => {
  const make = (): Store => (kind === 'memory' ? new MemoryStore() : sqlite(dbFile()));

  it('is there once finished, whole or in pieces, and not before', () => {
    const store = make();
    const writer = store.newBlob(project.id);
    for (let at = 0; at < big.length; at += 700_001) writer.write(big.subarray(at, at + 700_001));
    expect(store.openBlob(project.id, bigSha)).toBeNull();
    expect(store.blobBytes(project.id)).toBe(0);
    writer.finish(bigSha);
    writer.drop();
    expect(store.blobBytes(project.id)).toBe(big.length);
    const blob = store.openBlob(project.id, bigSha)!;
    expect(blob.size).toBe(big.length);
    // Read twice: each reading starts from the beginning.
    for (let time = 0; time < 2; time += 1) expect(Buffer.compare(joined(blob), big)).toBe(0);
    expect(Buffer.compare(store.getBlob(project.id, bigSha)!, big)).toBe(0);
  });

  it('is refused and leaves nothing when its bytes are not those of its name; an empty one is a blob too', () => {
    const store = make();
    const writer = store.newBlob(project.id);
    writer.write(big);
    expect(codeOf(() => writer.finish('a'.repeat(64)))).toBe('hash_mismatch');
    expect(store.listBlobs()).toEqual([]);
    store.newBlob(project.id).finish(sha256Hex(new Uint8Array(0)));
    expect(joined(store.openBlob(project.id, sha256Hex(new Uint8Array(0)))!)).toEqual(new Uint8Array(0));
  });

  it('two uploads at once do not pass the limit of the project together', () => {
    const store = make();
    const node = new Node(store, new VirtualClock(T0), new SeededRandom(1), { maxProjectBytes: 100 });
    const [a, b] = [new Uint8Array(60).fill(1), new Uint8Array(60).fill(2)];
    const first = node.jobs.receiveBlob(project.id, sha256Hex(a));
    const second = node.jobs.receiveBlob(project.id, sha256Hex(b));
    first.write(a);
    expect(codeOf(() => second.write(b))).toBe('quota_exceeded');
    second.drop();
    first.finish();
    // What a dropped upload took is free again.
    const third = node.jobs.receiveBlob(project.id, sha256Hex(b));
    third.write(b.subarray(0, 40));
    third.drop();
    node.jobs.putBlob(project.id, sha256Hex(b.subarray(0, 40)), b.subarray(0, 40));
    expect(store.blobBytes(project.id)).toBe(100);
  });
});

describe('SqliteStore blobs on disk', () => {
  it('keeps no piece of an upload that was dropped, refused, repeated, or cut by a restart, nor of a deleted blob', () => {
    const path = dbFile();
    const store = sqlite(path);
    const dropped = store.newBlob(project.id);
    dropped.write(big);
    dropped.drop();
    const refused = store.newBlob(project.id);
    refused.write(big);
    expect(codeOf(() => refused.finish('a'.repeat(64)))).toBe('hash_mismatch');
    for (let time = 0; time < 2; time += 1) store.putBlob(project.id, bigSha, big);
    expect(piecesIn(path)).toBe(3);
    store.newBlob(project.id).write(big);
    expect(piecesIn(path)).toBe(6);
    store.close();
    const again = sqlite(path);
    expect(piecesIn(path)).toBe(3);
    // The next one does not take the place of one already there.
    again.putBlob(project.id, sha256Hex(utf8('x')), utf8('x'));
    expect(Buffer.compare(again.getBlob(project.id, bigSha)!, big)).toBe(0);
    again.deleteBlob(project.id, bigSha);
    expect(piecesIn(path)).toBe(1);
  });

  it('takes the blobs of a file of version 1, where each was one row', () => {
    const path = dbFile();
    sqlite(path).close();
    const old = new DatabaseSync(path);
    old.exec(`DROP TABLE stored_blobs; DROP TABLE blob_pieces; UPDATE meta SET value = '1' WHERE name = 'schema';
      CREATE TABLE blobs (project TEXT NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (project, sha256));`);
    const exact = big.subarray(0, 2 * PIECE_BYTES);
    const all = [big, exact, utf8('small'), new Uint8Array(0)];
    for (const bytes of all) old.prepare('INSERT INTO blobs VALUES (?, ?, ?)').run(project.id, sha256Hex(bytes), bytes);
    old.close();
    for (let time = 0; time < 2; time += 1) {
      const store = sqlite(path);
      for (const bytes of all) expect(Buffer.compare(store.getBlob(project.id, sha256Hex(bytes))!, bytes)).toBe(0);
      expect(store.blobBytes(project.id)).toBe(all.reduce((sum, bytes) => sum + bytes.length, 0));
      store.close();
    }
  });
});

async function served(options: { maxBlobBytes?: number; maxProjectBytes?: number } = {}) {
  const path = dbFile();
  const store = sqlite(path);
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(2), options.maxProjectBytes === undefined ? {} : { maxProjectBytes: options.maxProjectBytes });
  const server = new NodeServer({
    node,
    clock,
    random: new SeededRandom(3),
    admitted: { projects: [project.id], donors: [] },
    ...(options.maxBlobBytes === undefined ? {} : { maxBlobBytes: options.maxBlobBytes }),
  });
  cleanups.push(() => server.close());
  const url = await server.listen();
  let token = '';
  const link = new HttpProjectLink({
    url,
    key: project,
    fetch: (to, init) => {
      token = (init.headers as Record<string, string>).authorization ?? token;
      return fetch(to, init);
    },
  });
  return { path, store, url, link, token: () => token };
}

describe('a blob over HTTP', () => {
  it('goes and comes back whole, sent twice changes nothing, and the second gets the same answer', async () => {
    const w = await served();
    const body: Pieces = { size: big.length, read: () => [big.subarray(0, 10), big.subarray(10)] };
    for (let time = 0; time < 2; time += 1) await w.link.putBlob(bigSha, body);
    expect(Buffer.compare(await gather(await w.link.getBlob(bigSha)), big)).toBe(0);
    expect(piecesIn(w.path)).toBe(3);
  });

  it('is refused on its way, with the reason, when it is over the limit of one blob or of the project', async () => {
    let read = 0;
    const endless = (size: number): Pieces => ({
      size,
      *read() {
        for (read = 0; read < size; read += PIECE_BYTES) yield new Uint8Array(PIECE_BYTES);
      },
    });
    for (const [options, code] of [[{ maxBlobBytes: 3 * PIECE_BYTES }, 'too_large'], [{ maxProjectBytes: 3 * PIECE_BYTES }, 'quota_exceeded']] as const) {
      const w = await served(options);
      expect(await codeOfCall(w.link.putBlob(bigSha, endless(512 * PIECE_BYTES)))).toBe(code);
      expect(read).toBeLessThan(200 * PIECE_BYTES);
      expect(piecesIn(w.path)).toBe(0);
      // The session and the node are fit for the next call.
      expect(await w.link.workers()).toEqual([]);
    }
  });

  it('sent without end under the name of a blob that is there is cut at the size of the blob, and not a piece of it is written', async () => {
    const w = await served();
    await w.link.putBlob(bigSha, big);
    let read = 0;
    const endless: Pieces = {
      size: 512 * PIECE_BYTES,
      *read() {
        for (read = 0; read < 512 * PIECE_BYTES; read += PIECE_BYTES) yield new Uint8Array(PIECE_BYTES);
      },
    };
    expect(await codeOfCall(w.link.putBlob(bigSha, endless))).toBe('hash_mismatch');
    expect(read).toBeLessThan(200 * PIECE_BYTES);
    expect(piecesIn(w.path)).toBe(3);
    expect(Buffer.compare(await gather(await w.link.getBlob(bigSha)), big)).toBe(0);
  });

  it('cut on its way to the node leaves nothing there', async () => {
    const w = await served();
    await w.link.workers();
    await new Promise<void>((resolve) => {
      const sending = request(`${w.url}/v1/blobs/${bigSha}`, { method: 'PUT', headers: { authorization: w.token(), 'content-length': big.length } });
      sending.on('error', () => undefined);
      sending.on('close', resolve);
      sending.write(big.subarray(0, PIECE_BYTES + 5), () => setTimeout(() => sending.destroy(), 50));
    });
    for (let waited = 0; waited < 2_000 && piecesIn(w.path) > 0; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(piecesIn(w.path)).toBe(0);
    expect(w.store.listBlobs()).toEqual([]);
  });

  it('cut on its way back is no reply, never a shorter blob', async () => {
    const w = await served();
    await w.link.putBlob(bigSha, big);
    const db = new DatabaseSync(w.path);
    db.exec('DELETE FROM blob_pieces WHERE n = 1');
    db.close();
    expect(await codeOfCall(w.link.getBlob(bigSha).then(gather))).toBe('no_reply');
  });

  it('two pieces swapped on the way are refused, and nothing of it stays', async () => {
    const w = await served();
    const swapped: Pieces = { size: big.length, read: () => [big.subarray(PIECE_BYTES, 2 * PIECE_BYTES), big.subarray(0, PIECE_BYTES), big.subarray(2 * PIECE_BYTES)] };
    expect(await codeOfCall(w.link.putBlob(bigSha, swapped))).toBe('hash_mismatch');
    expect(piecesIn(w.path)).toBe(0);
  });
});
