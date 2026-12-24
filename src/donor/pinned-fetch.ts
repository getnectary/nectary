// A node that made its own certificate has an address with its key at the end, `https://192.168.1.5:7443#<key>`.
// This is the fetch for such an address: whoever answers has to hold that key, and until it has shown so, not a
// byte of the call leaves. It is for the node alone: every other connection of the process goes on asking for a
// certificate that an authority signed.

import { X509Certificate } from 'node:crypto';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { Agent, request } from 'node:https';
import { isIP } from 'node:net';
import { Readable, type Duplex } from 'node:stream';
import type { ReadableStream as WebStream } from 'node:stream/web';
import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { isKeyId, NectaryError } from '../protocol/index.ts';

/** A machine that is off says nothing: the attempt ends here, and does not hold the program that made it. */
const CONNECT_MS = 10_000;

export interface NodeAddress {
  /** With no key and no slash at the end. */
  url: string;
  /** The key the node has to hold; null when its certificate is one that any https client can check. */
  pin: string | null;
}

/** Throws when what follows the # is not a whole key: an address cut short must not pass for one with no key. */
export function readAddress(address: string): NodeAddress {
  const at = address.indexOf('#');
  const url = (at < 0 ? address : address.slice(0, at)).replace(/\/+$/, '');
  if (at < 0) return { url, pin: null };
  const pin = address.slice(at + 1);
  if (!isKeyId(`ed25519:${pin}`)) throw new NectaryError('bad_request', `${printed(url)}: what follows the # is not the whole key of a node: copy the address again`);
  if (!url.startsWith('https:')) throw new NectaryError('bad_request', `${printed(url)}: an address with the key of a node is https`);
  return { url, pin };
}

const printed = (text: string): string => text.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 200);

/** The key in the certificate the other side showed, and proved to hold when the connection was made. */
function keyOf(socket: TLSSocket): string | null {
  const { raw } = socket.getPeerCertificate();
  if (raw === undefined) return null;
  const { publicKey } = new X509Certificate(raw);
  return publicKey.asymmetricKeyType === 'ed25519' ? (publicKey.export({ format: 'jwk' }).x ?? null) : null;
}

/**
 * What whoever answers at an https address shows, for a first connection to a node whose key nobody gave: `pin`, the
 * key of a certificate a node makes for itself, or null; `vouched`, true when any https client would trust it as it is.
 * Nothing is sent. It tells who answers now, and no more: its owner compares the key with the one the node shows.
 */
export function shownAt(address: string): Promise<{ pin: string | null; vouched: boolean }> {
  const { hostname, port } = new URL(address);
  const host = hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: Number(port === '' ? 443 : port), minVersion: 'TLSv1.2', ...(isIP(host) === 0 ? { servername: host } : {}), rejectUnauthorized: false });
    const late = AbortSignal.timeout(CONNECT_MS);
    const cut = (): void => void socket.destroy(new Error(`${host} did not answer within ${CONNECT_MS / 1000} s`));
    late.addEventListener('abort', cut);
    socket.once('error', (error) => {
      late.removeEventListener('abort', cut);
      reject(error);
    });
    socket.once('secureConnect', () => {
      late.removeEventListener('abort', cut);
      const shown = { pin: keyOf(socket), vouched: socket.authorized };
      socket.destroy();
      resolve(shown);
    });
  });
}

class PinnedAgent extends Agent {
  private readonly pin: string;

  constructor(pin: string) {
    super({ keepAlive: true });
    this.pin = pin;
  }

  /** Hands the connection over only once the key is checked: nothing is written on it before. */
  override createConnection(options: RequestOptions, callback?: (error: Error | null, stream: Duplex) => void): Duplex | null | undefined {
    const host = String(options.host ?? options.hostname).replace(/^\[|\]$/g, '');
    const settings: ConnectionOptions = {
      host,
      port: Number(options.port ?? 443),
      minVersion: 'TLSv1.2',
      ...(isIP(host) === 0 ? { servername: host } : {}),
      // No authority signed it: the key is what is checked, below.
      rejectUnauthorized: false,
    };
    const socket = connect(settings);
    const late = AbortSignal.timeout(CONNECT_MS);
    const cut = (): void => void socket.destroy(new Error(`${host}:${settings.port} did not answer within ${CONNECT_MS / 1000} s`));
    late.addEventListener('abort', cut);
    const failed = (error: Error): void => {
      late.removeEventListener('abort', cut);
      callback?.(error, socket);
    };
    socket.once('error', failed);
    socket.once('secureConnect', () => {
      late.removeEventListener('abort', cut);
      socket.off('error', failed);
      if (keyOf(socket) === this.pin) return callback?.(null, socket);
      socket.on('error', () => undefined);
      socket.destroy();
      failed(new Error(`whoever answers at ${host}:${settings.port} does not hold the key in the node's address: it is another node, or somebody in between`));
    });
    return undefined;
  }
}

/** Does what this program asks of a fetch, no more: a body of text or a stream, an answer read as it comes, a signal. */
export function pinnedFetch(pin: string): (url: string, init: RequestInit) => Promise<Response> {
  const agent = new PinnedAgent(pin);
  return (url, init) =>
    new Promise((resolve, reject) => {
      const signal = init.signal ?? undefined;
      const req = request(url, { agent, method: init.method ?? 'GET', headers: { ...(init.headers as Record<string, string>) }, ...(signal === undefined ? {} : { signal }) });
      // Kept to the end: a line cut after the answer began is told to whoever reads the answer.
      req.on('error', (error) => reject(signal?.aborted === true && signal.reason instanceof Error ? signal.reason : error));
      req.once('response', (res) => {
        try {
          resolve(answer(res));
        } catch (error) {
          res.destroy();
          reject(error as Error);
        }
      });
      if (init.body instanceof ReadableStream) {
        const body = Readable.fromWeb(init.body as WebStream<Uint8Array>);
        body.once('error', (error) => req.destroy(error));
        req.once('close', () => body.destroy());
        body.pipe(req);
      } else req.end(init.body ?? undefined);
    });
}

function answer(res: IncomingMessage): Response {
  const status = res.statusCode ?? 0;
  // The node never redirects: whoever does is not the node.
  if (status >= 300 && status < 400) throw new Error(`the answer is a redirect (${status})`);
  const headers = { 'content-type': res.headers['content-type'] ?? '' };
  if (status !== 204) return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers });
  res.resume();
  return new Response(null, { status, headers });
}
