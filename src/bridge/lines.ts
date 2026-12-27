// JSON-RPC 2.0, one message per line, as MCP's stdio transport speaks it. Requests are answered as
// each completes, so a long `wait` does not hold up a `status`. A notification (no `id`) gets no
// answer, whatever happens to it.

import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { asNectaryError, NectaryError } from '../protocol/index.ts';

export type Params = Record<string, unknown>;
export type Handler = (params: Params) => Promise<unknown>;

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
/** JSON-RPC's code for an application error; the Nectary code is in `data.code`. */
export const APP_ERROR = -32000;

/** An error the peer gets as a JSON-RPC error with this code, not as an application error. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Answers each request line as it completes; resolves when the input ends and every answer is out. */
export async function serveLines(handlers: Record<string, Handler>, input: Readable, output: Writable): Promise<void> {
  const pending = new Set<Promise<void>>();
  const write = (message: unknown): void => {
    output.write(JSON.stringify(message) + '\n');
  };
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim() === '') continue;
    let request: { id?: unknown; method?: unknown; params?: unknown };
    try {
      request = JSON.parse(line) as typeof request;
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: PARSE_ERROR, message: 'not JSON' } });
      continue;
    }
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      write({ jsonrpc: '2.0', id: null, error: { code: INVALID_REQUEST, message: 'a request is a JSON object' } });
      continue;
    }
    const notification = !('id' in request);
    const id = request.id ?? null;
    const handler = typeof request.method === 'string' && Object.hasOwn(handlers, request.method) ? handlers[request.method] : undefined;
    if (handler === undefined) {
      if (!notification) write({ jsonrpc: '2.0', id, error: { code: METHOD_NOT_FOUND, message: `no method ${String(request.method)}` } });
      continue;
    }
    const params = (typeof request.params === 'object' && request.params !== null ? request.params : {}) as Params;
    const answer = Promise.resolve()
      .then(() => handler(params))
      .then(
        (result) => {
          if (!notification) write({ jsonrpc: '2.0', id, result: result ?? null });
        },
        (thrown: unknown) => {
          if (notification) return;
          if (thrown instanceof RpcError) {
            write({ jsonrpc: '2.0', id, error: { code: thrown.code, message: thrown.message, ...(thrown.data === undefined ? {} : { data: thrown.data }) } });
            return;
          }
          const error = thrown instanceof NectaryError ? thrown : asNectaryError(thrown);
          write({ jsonrpc: '2.0', id, error: { code: APP_ERROR, message: error.message, data: { code: error.code, details: error.details } } });
        },
      );
    const tracked = answer.finally(() => pending.delete(tracked));
    pending.add(tracked);
  }
  await Promise.all(pending);
}
