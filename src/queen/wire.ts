// What a command and the service of its machine say to each other, over a socket only their user can open. A call
// is one line of JSON and, after it, the bytes that go with it; so is its answer. The files a job takes and the
// ones it brings are read and written by the command, as its user, where it was started: the service gets bytes and
// gives bytes, and opens no path a call names but the folder of a queen.
//
// `/hello` and `/retire` are how one version of this code finds out that another one runs and takes its place:
// they stay as they are.

import { request } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { piecesOf, type Body } from '../node/index.ts';
import { asNectaryError, errorFromWire, NectaryError, utf8, type KeyId } from '../protocol/index.ts';

/** The line of a call: instructions, or what a job last printed, are the longest thing in it. */
const MAX_LINE_BYTES = 64 * 1024 * 1024;
/** A service that seals a large folder for another command answers nobody meanwhile. */
const HELLO_MS = 60_000;

const id = z.string().min(1).max(256);
const FileSchema = z.object({ path: z.string(), size: z.number().int().min(0), archive: z.boolean().optional() });

export const CallSchema = z.discriminatedUnion('call', [
  z.object({ call: z.literal('queen') }),
  // The rest of the spec is checked by the bridge, as it is when nothing stands in between.
  z.object({ call: z.literal('start'), spec: z.object({ requestId: z.string().min(1) }).passthrough(), files: z.array(FileSchema) }),
  z.object({ call: z.literal('status'), id }),
  z.object({ call: z.literal('wait'), id, max_ms: z.number().min(0).optional() }),
  z.object({ call: z.literal('logs'), id }),
  z.object({ call: z.literal('open'), mark: z.object({ cursor: z.number(), open: z.array(z.string()) }).optional() }),
  z.object({ call: z.literal('result'), id }),
  z.object({ call: z.literal('file'), id, name: z.string().min(1), max_bytes: z.number().optional() }),
  z.object({ call: z.literal('send'), id, text: z.string() }),
  z.object({ call: z.literal('stop'), id, reason: z.string().optional() }),
  z.object({ call: z.literal('close'), id }),
  z.object({ call: z.literal('workers') }),
  z.object({ call: z.literal('asking') }),
  z.object({ call: z.literal('meet') }),
  z.object({ call: z.literal('aside') }),
  z.object({ call: z.literal('remove_aside'), ids: z.union([z.literal('all'), z.array(z.string())]) }),
]);
export type Call = z.infer<typeof CallSchema>;

/** Every call names its queen by the folder that has its key. */
export const QueenSchema = z.object({ queen: z.string().min(1).max(4096) });

export interface Hello {
  /** Of the code it runs: another one takes its place. */
  print: string;
  pid: number;
  since_ms: number;
  page: { url: string } | { problem: string };
  queens: Array<{ dir: string; id?: KeyId; node?: string; error?: string }>;
}

/** What an answer has beside its value, or beside its error: the lines the bridge said meanwhile, which were for whoever called. */
export interface Answered<T> {
  value: T;
  said: string[];
}

export function* framed(line: unknown, bodies: Body[] = []): Generator<Uint8Array> {
  yield utf8(`${JSON.stringify(line)}\n`);
  for (const body of bodies) yield* piecesOf(body);
}

/** The line of `from` and, behind it, the bytes that follow: to be read in that order, once. */
export async function unframed(from: AsyncIterable<Uint8Array>): Promise<{ line: unknown; rest: AsyncGenerator<Uint8Array> }> {
  const pieces = from[Symbol.asyncIterator]();
  const head: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await pieces.next();
    if (done === true) throw gone('cut in the middle');
    const end = value.indexOf(10);
    head.push(end < 0 ? value : value.subarray(0, end));
    size += head.at(-1)!.length;
    if (size > MAX_LINE_BYTES) throw new NectaryError('too_large', 'the call says too much in its first line', { details: { limit: MAX_LINE_BYTES } });
    if (end < 0) continue;
    let line: unknown;
    try {
      line = JSON.parse(Buffer.concat(head).toString('utf8'));
    } catch {
      throw new NectaryError('bad_request', 'the first line is not JSON');
    }
    return { line, rest: following(value.subarray(end + 1), pieces) };
  }
}

async function* following(first: Uint8Array, pieces: AsyncIterator<Uint8Array>): AsyncGenerator<Uint8Array> {
  if (first.length > 0) yield first;
  for (let next = await pieces.next(); next.done !== true; next = await pieces.next()) yield next.value;
}

/** The service was not there, or left in the middle: the same call can be made again to the one that comes next. */
export const isGone = (thrown: unknown): boolean => thrown instanceof NectaryError && thrown.details.service === 'gone';

export const gone = (why: string): NectaryError => new NectaryError('unavailable', `the nectary service of this machine does not answer (${why})`, { details: { service: 'gone' } });

/** One call: its answer as it came, a refusal too. */
export async function exchange(socket: string, path: string, line: unknown, bodies: Body[] = [], limitMs?: number): Promise<{ line: unknown; rest: AsyncGenerator<Uint8Array> }> {
  let fault: unknown;
  const body = function* (): Generator<Uint8Array> {
    try {
      yield* framed(line, bodies);
    } catch (thrown) {
      // A file that went away while it was read is not the service's doing.
      fault = thrown;
      throw thrown;
    }
  };
  const req = request({ socketPath: socket, path, method: 'POST', agent: false, ...(limitMs === undefined ? {} : { signal: AbortSignal.timeout(limitMs) }) });
  const response = new Promise<AsyncIterable<Uint8Array>>((resolve, reject) => {
    req.once('response', resolve);
    req.once('error', reject);
    req.once('close', () => reject(new Error('closed')));
  });
  try {
    const [answer] = await Promise.all([response, pipeline(Readable.from(body(), { objectMode: false }), req)]);
    const got = await unframed(answer);
    return { line: got.line, rest: whole(got.rest) };
  } catch (thrown) {
    if (fault !== undefined) throw asNectaryError(fault);
    if (thrown instanceof NectaryError) throw thrown;
    throw gone(reasonOf(thrown));
  }
}

/** What an answer says; a refusal is thrown. */
export function answered<T>(line: unknown): T {
  if (typeof line === 'object' && line !== null && 'error' in line) throw errorFromWire(line);
  return line as T;
}

async function* whole(rest: AsyncGenerator<Uint8Array>): AsyncGenerator<Uint8Array> {
  try {
    yield* rest;
  } catch (thrown) {
    throw gone(reasonOf(thrown));
  }
}

const reasonOf = (thrown: unknown): string => (thrown as NodeJS.ErrnoException).code ?? (thrown instanceof Error ? thrown.message : String(thrown));

/** What runs behind `socket`, or null when nothing does. */
export async function hello(socket: string): Promise<Hello | null> {
  try {
    const said = answered<Hello>((await exchange(socket, '/hello', {}, [], HELLO_MS)).line);
    // Another version may name them otherwise, and is asked only to find out that it is another.
    return { ...said, queens: said.queens ?? [] };
  } catch (thrown) {
    if (!isGone(thrown)) throw thrown;
    // Nothing there, or nobody behind it any more. Anything else is one that runs and does not answer.
    if (/ENOENT|ECONNREFUSED|ECONNRESET|EPIPE|ENOTSOCK|closed/.test((thrown as NectaryError).message)) return null;
    throw thrown;
  }
}

/** A ticket for its page, good once, and where the page is. */
export async function ticketFor(socket: string): Promise<{ ticket: string; page: Hello['page'] }> {
  return answered((await exchange(socket, '/ticket', {}, [], HELLO_MS)).line);
}

/** Has it take no more calls, and end once those it has are answered. Its page and its socket are free when this resolves. */
export async function retire(socket: string): Promise<void> {
  try {
    await exchange(socket, '/retire', {}, [], HELLO_MS);
  } catch (thrown) {
    if (!isGone(thrown)) throw thrown;
  }
}
