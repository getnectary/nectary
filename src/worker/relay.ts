// The only way out of a job's container: a port on its loopback, whose connections all travel over
// the stdin and stdout of this program to the worker. It decides nothing; the worker's proxy does.
//
// The worker sends this file's text to a container of its own that has no network, and the job's
// container shares that one's loopback. So it imports nothing but Node, and the two ends of the
// pipe are the same code.
//
// A frame: stream id (4 bytes), kind (1), length (4), payload.

import { createServer } from 'node:net';
import { Duplex, pipeline, type Readable, type Writable } from 'node:stream';

const KINDS = { open: 0, data: 1, end: 2, close: 3, credit: 4, ready: 5 } as const;
const HEAD_BYTES = 9;
const MAX_FRAME_BYTES = 64 * 1024;
/** Bytes of one stream on their way and not yet taken: a slow one holds up only itself. */
const WINDOW_BYTES = 256 * 1024;
const MAX_STREAMS = 256;

type Send = (id: number, kind: number, payload?: Buffer) => void;

class MuxStream extends Duplex {
  private readonly id: number;
  private readonly send: Send;
  private readonly gone: () => void;
  private credit = WINDOW_BYTES;
  private held: { chunk: Buffer; done: () => void } | null = null;
  /** Received and not yet given back as credit. */
  private owed = 0;
  private sentEnd = false;
  private gotEnd = false;
  private cut = false;

  constructor(id: number, send: Send, gone: () => void) {
    super();
    this.id = id;
    this.send = send;
    this.gone = gone;
    // Its owner hears of it through `pipeline`; one nobody listens to must not end the process.
    this.on('error', () => undefined);
  }

  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    this.held = { chunk, done };
    this.flush();
  }

  override _final(done: () => void): void {
    this.sentEnd = true;
    this.send(this.id, KINDS.end);
    done();
  }

  override _read(): void {
    this.repay();
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    this.held = null;
    // After both ends nothing is left to cut, and the other side may still be reading.
    if (!this.cut && !(this.sentEnd && this.gotEnd)) this.send(this.id, KINDS.close);
    this.gone();
    done(error);
  }

  received(kind: number, payload: Buffer): void {
    if (kind === KINDS.data) {
      this.owed += payload.length;
      if (this.owed > WINDOW_BYTES) this.destroy(new Error('more than the window'));
      else if (this.push(payload)) this.repay();
    } else if (kind === KINDS.end) {
      this.gotEnd = true;
      this.push(null);
    } else if (kind === KINDS.credit && payload.length === 4) {
      this.credit += payload.readUInt32BE(0);
      this.flush();
    } else if (kind === KINDS.close) {
      this.cut = true;
      this.destroy();
    }
  }

  private flush(): void {
    while (this.held !== null && this.credit > 0) {
      const { chunk, done } = this.held;
      const part = chunk.subarray(0, Math.min(chunk.length, this.credit, MAX_FRAME_BYTES));
      this.credit -= part.length;
      this.send(this.id, KINDS.data, part);
      if (part.length < chunk.length) this.held = { chunk: chunk.subarray(part.length), done };
      else {
        this.held = null;
        done();
      }
    }
  }

  private repay(): void {
    if (this.owed === 0) return;
    const payload = Buffer.alloc(4);
    payload.writeUInt32BE(this.owed);
    this.owed = 0;
    this.send(this.id, KINDS.credit, payload);
  }
}

/** Many connections over one pair of pipes. */
export class Mux {
  private readonly out: Writable;
  private readonly onStream: (stream: Duplex) => void;
  private readonly onReady: (port: number) => void;
  private readonly streams = new Map<number, MuxStream>();
  private last = 0;
  private rest: Buffer = Buffer.alloc(0);

  constructor(from: Readable, out: Writable, on: { stream?: (stream: Duplex) => void; ready?: (port: number) => void } = {}) {
    this.out = out;
    this.onStream = on.stream ?? ((stream) => stream.destroy());
    this.onReady = on.ready ?? (() => undefined);
    // The other end may be gone at any moment: the streams are what tells their owners.
    out.on('error', () => this.close());
    from.on('error', () => this.close());
    from.on('close', () => this.close());
    from.on('data', (bytes: Buffer) => this.take(bytes));
  }

  /** A connection from this end. */
  open(): Duplex {
    this.last += 1;
    this.send(this.last, KINDS.open);
    return this.add(this.last);
  }

  ready(port: number): void {
    const payload = Buffer.alloc(4);
    payload.writeUInt32BE(port);
    this.send(0, KINDS.ready, payload);
  }

  close(): void {
    for (const stream of [...this.streams.values()]) stream.destroy();
  }

  private add(id: number): MuxStream {
    const stream = new MuxStream(id, (to, kind, payload) => this.send(to, kind, payload), () => this.streams.delete(id));
    this.streams.set(id, stream);
    return stream;
  }

  private send(id: number, kind: number, payload: Buffer = Buffer.alloc(0)): void {
    if (this.out.destroyed || this.out.writableEnded) return;
    const head = Buffer.alloc(HEAD_BYTES);
    head.writeUInt32BE(id, 0);
    head.writeUInt8(kind, 4);
    head.writeUInt32BE(payload.length, 5);
    this.out.write(payload.length === 0 ? head : Buffer.concat([head, payload]));
  }

  private take(bytes: Buffer): void {
    this.rest = this.rest.length === 0 ? bytes : Buffer.concat([this.rest, bytes]);
    while (this.rest.length >= HEAD_BYTES) {
      const length = this.rest.readUInt32BE(5);
      if (length > MAX_FRAME_BYTES) {
        this.close();
        this.out.destroy();
        this.rest = Buffer.alloc(0);
        return;
      }
      if (this.rest.length < HEAD_BYTES + length) return;
      const [id, kind] = [this.rest.readUInt32BE(0), this.rest.readUInt8(4)];
      const payload = Buffer.from(this.rest.subarray(HEAD_BYTES, HEAD_BYTES + length));
      this.rest = this.rest.subarray(HEAD_BYTES + length);
      if (kind === KINDS.ready && length === 4) this.onReady(payload.readUInt32BE(0));
      else if (kind === KINDS.open) {
        if (this.streams.size < MAX_STREAMS && !this.streams.has(id)) this.onStream(this.add(id));
        else this.send(id, KINDS.close);
      } else this.streams.get(id)?.received(kind, payload);
    }
  }
}

/** Both ways, until both are done; a fault on either ends the two. */
export function join(a: Duplex, b: Duplex): void {
  pipeline(a, b, a, () => {
    a.destroy();
    b.destroy();
  });
}

/** The program in the container: a free port of the loopback, said to the worker once it listens. */
export function serve(): void {
  const mux = new Mux(process.stdin, process.stdout);
  const server = createServer({ allowHalfOpen: true }, (socket) => join(socket, mux.open()));
  server.maxConnections = MAX_STREAMS;
  server.listen(0, '127.0.0.1', () => mux.ready((server.address() as { port: number }).port));
  // The worker is gone, and with it the way out.
  process.stdin.on('close', () => process.exit(0));
  process.stdin.on('end', () => process.exit(0));
}
