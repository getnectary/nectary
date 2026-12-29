// How the commands of a machine speak to the worker that runs there: a word to its socket, JSON back. The socket is in a
// folder of its user alone, so whoever can ask is who could as well end the process.

import { rmSync, chmodSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { asNectaryError, ERROR_CODES, errorFromWire, errorToWire, NectaryError } from '../protocol/index.ts';

const ASK_MS = 10_000;
const MAX_ANSWER_BYTES = 256 * 1024;

export type Words = Record<string, () => unknown>;

/** Answers at `socket`, where nobody else does: what is there is of one that is gone. */
export async function listenControl(socket: string, words: Words): Promise<Server> {
  rmSync(socket, { force: true });
  const server = createServer((req, res) => {
    void (async () => {
      const word = (req.url ?? '').slice(1);
      try {
        if (req.method !== 'POST' || !Object.hasOwn(words, word)) throw new NectaryError('not_found', `it knows no ${word}`);
        res.end(JSON.stringify((await words[word]!()) ?? {}));
      } catch (thrown) {
        const error = asNectaryError(thrown);
        res.writeHead(ERROR_CODES[error.code].http).end(JSON.stringify(errorToWire(error)));
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => (server.off('error', reject), resolve()));
  });
  chmodSync(socket, 0o600);
  return server;
}

/** What it answers; null when nobody is there. */
export async function askControl<T>(socket: string, word: string): Promise<T | null> {
  const answer = await new Promise<string | null>((resolve, reject) => {
    const req = request({ socketPath: socket, path: `/${word}`, method: 'POST', agent: false, signal: AbortSignal.timeout(ASK_MS) }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (part: string) => {
        text += part;
        if (text.length > MAX_ANSWER_BYTES) req.destroy(new Error('too long an answer'));
      });
      res.on('end', () => resolve(text));
      res.on('error', reject);
    });
    req.on('error', (error: NodeJS.ErrnoException) => (['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '') ? resolve(null) : reject(new NectaryError('unavailable', `the worker of this machine does not answer: ${error.message}`))));
    req.end();
  });
  if (answer === null) return null;
  const read: unknown = JSON.parse(answer);
  if (typeof read === 'object' && read !== null && 'error' in read) throw errorFromWire(read);
  return read as T;
}
