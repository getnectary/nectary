// Blobs as they move: in pieces, so that no program holds one whole. A `Body` is what is sent, and
// can be read again when a call is repeated; `Arriving` is what comes over a link, read once.

import { createHash, type Hash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { NectaryError } from '../protocol/index.ts';

/** Most bytes read, stored or sent at a time. */
export const PIECE_BYTES = 1024 * 1024;

export interface Pieces {
  readonly size: number;
  /** From the start, each time it is called. */
  read(): Iterable<Uint8Array>;
}

export type Body = Uint8Array | Pieces;
export type Arriving = Uint8Array | AsyncIterable<Uint8Array>;

export function sizeOf(body: Body): number {
  return body instanceof Uint8Array ? body.length : body.size;
}

export function* piecesOf(body: Body): Generator<Uint8Array> {
  if (!(body instanceof Uint8Array)) return yield* body.read();
  for (let at = 0; at < body.length; at += PIECE_BYTES) yield body.subarray(at, at + PIECE_BYTES);
}

export async function* arriving(from: Arriving): AsyncGenerator<Uint8Array> {
  if (from instanceof Uint8Array) yield* piecesOf(from);
  else yield* from;
}

/** All of it in memory: for what is known to be small. */
export async function gather(from: Arriving): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of arriving(from)) chunks.push(chunk);
  return new Uint8Array(Buffer.concat(chunks));
}

export function joined(body: Body): Uint8Array {
  return body instanceof Uint8Array ? body : new Uint8Array(Buffer.concat([...body.read()]));
}

/** SHA-256 of all of it. */
export function hashBody(body: Body): string {
  const hash = createHash('sha256');
  for (const piece of piecesOf(body)) hash.update(piece);
  return hash.digest('hex');
}

/** What an open file holds, from its start. The caller closes it. */
export function* readPieces(fd: number): Generator<Uint8Array> {
  for (let at = 0; ; ) {
    const piece = new Uint8Array(PIECE_BYTES);
    const got = readSync(fd, piece, 0, PIECE_BYTES, at);
    if (got === 0) return;
    yield got === PIECE_BYTES ? piece : piece.subarray(0, got);
    at += got;
  }
}

/** A file as a body. Throws when it is not there, or is not a plain file. */
export function fileBody(path: string): Pieces {
  const open = (): number => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const fd = open();
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new NectaryError('bad_request', `${path} is not a file`);
    return {
      size: info.size,
      *read() {
        const reading = open();
        try {
          yield* readPieces(reading);
        } finally {
          closeSync(reading);
        }
      },
    };
  } finally {
    closeSync(fd);
  }
}

/** A file being written, readable by its owner only unless `mode` says otherwise, that takes its name once it is whole. */
export class FileWriter {
  private readonly temp: string;
  private readonly fd: number;
  private readonly hash: Hash = createHash('sha256');
  private open = true;
  size = 0;

  /** `temp` must not exist: it is where the bytes go until `keep`. */
  constructor(temp: string, mode = 0o600) {
    this.temp = temp;
    this.fd = openSync(temp, 'wx', mode);
  }

  write(bytes: Uint8Array): void {
    this.hash.update(bytes);
    for (let at = 0; at < bytes.length; ) at += writeSync(this.fd, bytes, at);
    this.size += bytes.length;
  }

  /** Ends the writing and gives the SHA-256 of all of it. The file still waits for `keep` or `drop`. */
  finish(): string {
    fsyncSync(this.fd);
    this.close();
    return this.hash.digest('hex');
  }

  keep(path: string): void {
    renameSync(this.temp, path);
  }

  /** Safe to call at any point, also after `keep`. */
  drop(): void {
    this.close();
    rmSync(this.temp, { force: true });
  }

  /** What was written, once finished. */
  body(): Pieces {
    return fileBody(this.temp);
  }

  private close(): void {
    if (!this.open) return;
    this.open = false;
    closeSync(this.fd);
  }
}
