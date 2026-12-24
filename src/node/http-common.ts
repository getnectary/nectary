// What the node's two listeners share: how a body is read and an answer written. Not part of the node's
// public surface.

import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NectaryError } from '../protocol/index.ts';

/**
 * Values a JSON body may hold, lists and objects counted with what is in them. The largest honest body, a job
 * that names some thousands of blobs, is far under it. The schemas behind check every item of a list before
 * its length (zod before 4.6.6, GHSA-mrhx-c7xc-m3w5): a megabyte of them cost a fifth of a second and 150 MB.
 */
export const MAX_JSON_VALUES = 20_000;

/** Resolves with the port, once it listens there. Port 0 takes a free one. */
export async function openServer(server: Server, port: number, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host.replace(/^\[|\]$/g, ''), () => {
      server.off('error', reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

/** Stops listening and cuts every open connection. */
export async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections();
  await closed;
}

/** Where a request asks to go. What is not a path of this node is the caller's mistake, not a fault here. */
export function target(asked: string): URL {
  const url = asked.startsWith('/') && !asked.startsWith('//') && URL.canParse(asked, 'http://node') ? new URL(asked, 'http://node') : null;
  if (url === null) throw new NectaryError('bad_request', 'the request does not ask for a path of this node');
  return url;
}

export function parseJson(bytes: Uint8Array): unknown {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new NectaryError('bad_request', 'the body is not JSON');
  }
  if (holdsOver(value, MAX_JSON_VALUES)) {
    throw new NectaryError('bad_request', `the body holds more than ${MAX_JSON_VALUES} values, more than any call needs`);
  }
  return value;
}

/** Whether there are more than `most` values in it. Stops counting there, and never goes deeper by calling itself. */
function holdsOver(value: unknown, most: number): boolean {
  const left: unknown[] = [value];
  let seen = 0;
  while (left.length > 0) {
    const one = left.pop();
    seen += 1;
    if (typeof one !== 'object' || one === null) continue;
    const inside = Array.isArray(one) ? one : Object.values(one);
    if (seen + left.length + inside.length > most) return true;
    for (const item of inside) left.push(item);
  }
  return false;
}

export function readBody(req: IncomingMessage, limit: number, withinMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    const late = AbortSignal.timeout(withinMs);
    const cut = (): void => void req.destroy(new Error('the body took too long'));
    late.addEventListener('abort', cut);
    req.on('close', () => late.removeEventListener('abort', cut));
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      // A little over is answered, so an honest client reads why; past that the line is cut.
      if (size > 2 * limit + 64 * 1024) {
        req.destroy();
        reject(new NectaryError('too_large', 'the body is over the limit', { details: { limit } }));
      } else if (size > limit) over = true;
      else if (!over) chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) reject(new NectaryError('too_large', 'the body is over the limit', { details: { limit } }));
      else resolve(new Uint8Array(Buffer.concat(chunks)));
    });
    req.on('error', reject);
  });
}

export function send(res: ServerResponse, status: number, type: string | null, body: Uint8Array | null, more: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return;
  const headers: Record<string, string | number> = { ...more, 'content-length': body?.length ?? 0 };
  if (type !== null) headers['content-type'] = type;
  res.writeHead(status, headers);
  // A view, not a copy: the program that a machine installs from here is sent whole to each one that asks.
  res.end(body === null ? undefined : Buffer.from(body.buffer, body.byteOffset, body.byteLength));
}
