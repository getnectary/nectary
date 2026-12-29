// One process for each user of a machine that sends work: it holds the keys and the journals of its queens, talks to
// the node, and serves the page of their jobs. The commands and the MCP server are clients of it, so the work
// goes on being followed whichever of them comes and goes, and a page is there at an address a browser can keep.
//
// It can go at any moment and lose nothing: every job is in the journal of its queen before the node hears of it.

import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { StartSpec } from '../bridge/index.ts';
import type { Clock, Random } from '../ports.ts';
import { FileWriter, fileBody, type Body } from '../node/index.ts';
import { asNectaryError, ERROR_CODES, errorToWire, NectaryError, toHex } from '../protocol/index.ts';
import type { HeldQueen, Queens } from './queens.ts';
import { CallSchema, framed, QueenSchema, unframed, type Call, type Hello } from './wire.ts';

export interface QueenServiceOptions {
  queens: Queens;
  /** Of the code this runs. */
  print: string;
  pid: number;
  /** A folder of its own for the bytes on their way in and out. Made and taken away here. */
  passing: string;
  clock: Clock;
  random: Random;
  page: () => Hello['page'];
  /** Gives a ticket for the page, or says why there is no page. */
  ticket: () => string;
  /** Asked to go: whatever else it holds is let go before the call is answered. */
  leaving: () => Promise<void>;
}

interface Answer {
  value: unknown;
  bytes?: Body;
  /** Once the bytes are out, or will not go out. */
  after?: () => void;
}

export class QueenService {
  private readonly options: QueenServiceOptions;
  private readonly sinceMs: number;
  private server: Server | null = null;
  private open = 0;
  private idle: (() => void) | null = null;

  constructor(options: QueenServiceOptions) {
    this.options = options;
    this.sinceMs = options.clock.nowMs();
    mkdirSync(options.passing, { recursive: true, mode: 0o700 });
  }

  /** Listens at `socket`, a path nobody listens at. */
  async listen(socket: string): Promise<void> {
    // A wait is held for as long as it was asked for, and a large folder takes what it takes.
    const server = createServer({ requestTimeout: 0, headersTimeout: 0 }, (req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: socket }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
  }

  /** Takes no more calls. Those it has go on: `drained` says when they are answered. */
  stop(): void {
    this.server?.close();
    this.server = null;
  }

  async drained(): Promise<void> {
    if (this.open > 0) await new Promise<void>((resolve) => (this.idle = resolve));
    rmSync(this.options.passing, { recursive: true, force: true });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.open += 1;
    try {
      await this.answer(req, res);
    } catch {
      // Whoever asked went away in the middle: there is nobody to tell.
      res.destroy();
    } finally {
      this.open -= 1;
      if (this.open === 0) this.idle?.();
    }
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let answer: Answer;
    const said: string[] = [];
    try {
      // A first line that cannot be read is answered as any other refusal: closed on, it would look like a service that left.
      const { line, rest } = await unframed(req);
      try {
        answer = await this.do(req.url ?? '', line, rest, said);
      } finally {
        // An answer to a call that is still being sent could be lost with it.
        for await (const piece of rest) void piece;
      }
    } catch (thrown) {
      const error = asNectaryError(thrown);
      res.writeHead(ERROR_CODES[error.code].http, { 'content-type': 'application/json' });
      res.end(Buffer.concat([...framed({ ...errorToWire(error), said })]));
      return;
    }
    try {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      await pipeline(Readable.from(framed(answer.value, answer.bytes === undefined ? [] : [answer.bytes]), { objectMode: false }), res);
    } finally {
      answer.after?.();
    }
  }

  private async do(path: string, line: unknown, rest: AsyncIterable<Uint8Array>, said: string[]): Promise<Answer> {
    if (path === '/hello') return { value: this.hello() };
    if (path === '/ticket') return { value: { ticket: this.options.ticket(), page: this.options.page() } };
    if (path === '/retire') {
      this.stop();
      await this.options.leaving();
      return { value: {} };
    }
    if (path !== '/call') throw new NectaryError('not_found', `nothing at ${path}`);
    if (typeof line === 'object' && line !== null && 'project' in line && !('queen' in line)) {
      throw new NectaryError('unsupported_version', 'the Nectary that calls is older than the service of this machine: start it again, a Claude Code session too, and update it if it says this again');
    }
    const named = QueenSchema.safeParse(line);
    const parsed = CallSchema.safeParse(line);
    if (!named.success || !parsed.success) throw new NectaryError('bad_request', 'not a call this service has');
    const { queen, opening } = this.options.queens.at(named.data.queen);
    said.push(...opening);
    const heard = queen.listen();
    try {
      const { value, ...more } = await this.call(queen, parsed.data, rest);
      said.push(...heard());
      return { value: { value, said }, ...more };
    } catch (thrown) {
      said.push(...heard());
      throw thrown;
    }
  }

  private hello(): Hello {
    const { print, pid, page, queens } = this.options;
    return {
      print,
      pid,
      since_ms: this.sinceMs,
      page: page(),
      queens: queens.all().map((one) => ('error' in one ? one : { dir: one.dir, id: one.queen.open.queen, node: one.queen.open.node })),
    };
  }

  private async call(queen: HeldQueen, call: Call, rest: AsyncIterable<Uint8Array>): Promise<Answer> {
    const { bridge, queen: id, own } = queen.open;
    switch (call.call) {
      case 'queen':
        return { value: { id, own } };
      case 'start':
        return { value: await this.start(queen, call, rest) };
      case 'status':
        return { value: await bridge.status(call.id) };
      case 'wait':
        return { value: await bridge.wait(call.id, call.max_ms) };
      case 'logs':
        return { value: await bridge.logs(call.id) };
      case 'open':
        return { value: await bridge.open(call.mark) };
      case 'result':
        return { value: await bridge.result(call.id) };
      case 'file':
        return this.file(queen, call);
      case 'send':
        return { value: await bridge.send(call.id, call.text) };
      case 'stop':
        return { value: await bridge.stop(call.id, call.reason) };
      case 'close':
        return { value: await bridge.close(call.id) };
      case 'workers':
        return { value: await bridge.workers() };
      case 'asking':
        return { value: await bridge.asking() };
      case 'meet':
        return { value: await queen.meet() };
      case 'aside':
        return { value: bridge.aside() };
      case 'remove_aside':
        return { value: bridge.removeAside(call.ids) };
    }
  }

  /** The bytes of the inputs come one after another, in the order they are named, and wait on disk to be sealed. */
  private async start({ open: { bridge } }: HeldQueen, { spec, files }: Extract<Call, { call: 'start' }>, rest: AsyncIterable<Uint8Array>): Promise<unknown> {
    const kept: string[] = [];
    try {
      const bodies: NonNullable<StartSpec['files']> = [];
      const pieces = new Pieced(rest);
      for (const { path, size, archive } of files) {
        const place = this.place();
        kept.push(place);
        const writer = new FileWriter(place);
        try {
          await pieces.take(size, (bytes) => writer.write(bytes));
          writer.finish();
        } catch (thrown) {
          writer.drop();
          throw thrown;
        }
        bodies.push({ path, bytes: fileBody(place), ...(archive === undefined ? {} : { archive }) });
      }
      return await bridge.start({ ...(spec as unknown as StartSpec), files: bodies });
    } finally {
      // The bridge has its own copy, sealed, from before the node was asked.
      for (const place of kept) rmSync(place, { force: true });
    }
  }

  private async file({ open: { bridge } }: HeldQueen, { id, name, max_bytes }: Extract<Call, { call: 'file' }>): Promise<Answer> {
    if (max_bytes !== undefined) {
      const { bytes, ...file } = await bridge.getFile(id, name, max_bytes);
      return { value: file, bytes };
    }
    const place = this.place();
    const after = (): void => rmSync(place, { force: true });
    try {
      const file = await bridge.saveFile(id, name, place);
      return { value: file, bytes: fileBody(place), after };
    } catch (thrown) {
      after();
      throw thrown;
    }
  }

  private place(): string {
    return join(this.options.passing, toHex(this.options.random.bytes(12)));
  }
}

/** Bytes that come in pieces of any size, taken in parts of a known one. */
class Pieced {
  private readonly from: AsyncIterator<Uint8Array>;
  private left: Uint8Array = new Uint8Array(0);

  constructor(from: AsyncIterable<Uint8Array>) {
    this.from = from[Symbol.asyncIterator]();
  }

  async take(size: number, to: (bytes: Uint8Array) => void): Promise<void> {
    for (let missing = size; missing > 0; ) {
      if (this.left.length === 0) {
        const { value, done } = await this.from.next();
        if (done === true) throw new NectaryError('bad_request', 'a file ended before its size: it changed while it was read');
        this.left = value;
      }
      const part = this.left.subarray(0, missing);
      to(part);
      this.left = this.left.subarray(part.length);
      missing -= part.length;
    }
  }
}
