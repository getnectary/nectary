// A node that made its own certificate, and the clients that know it by the key in its address.

import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { createServer as createHttpsServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { connect, createServer as createTlsServer } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { HttpNodeLink, HttpSession, NoReply, readAddress, shownAt } from '../../src/donor/index.ts';
import { bothCertificates, browserCertificate, curlPins, MemoryStore, Node, NodeServer, ownCertificate, PIECE_BYTES, type Offer } from '../../src/node/index.ts';
import { NectaryError, sha256Hex } from '../../src/protocol/index.ts';
import { newKeyPair, SeededRandom, T0, VirtualClock } from '../../src/testkit/index.ts';

const keys = new SeededRandom(9101);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const own = ownCertificate(keys.bytes(32));
const other = ownCertificate(keys.bytes(32));
const OFFER: Offer = { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: {}, projects: [project.id], free_slots: 1 };

const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

async function node() {
  const clock = new VirtualClock(T0);
  const server = new NodeServer({
    node: new Node(new MemoryStore(), clock, new SeededRandom(7)),
    clock,
    random: new SeededRandom(8),
    admitted: { projects: [project.id], donors: [donor.id] },
    tls: own,
  });
  closing.push(() => server.close());
  return { server, url: await server.listen() };
}

/** Whoever answers with that certificate, as `handle` says. */
async function answering(handle: Parameters<typeof createHttpsServer>[1], { cert, key } = own): Promise<string> {
  const server: Server = createHttpsServer({ cert, key }, handle);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  closing.push(() => new Promise((done) => (server.close(() => done()), server.closeAllConnections())));
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const why = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'no error',
    (error: unknown) => (error instanceof NoReply ? `no reply: ${error.message}` : String(error)),
  );

describe('the certificate a node makes', () => {
  it('is the same for the same key, holds that key, is signed with it, and vouches for no other', () => {
    const seed = new Uint8Array(32).fill(7);
    const made = ownCertificate(seed);
    expect(ownCertificate(seed)).toEqual(made);
    const read = new X509Certificate(made.cert);
    expect(read.publicKey.export({ format: 'jwk' }).x).toBe(made.pin);
    expect(read.verify(read.publicKey)).toBe(true);
    expect(read.ca).toBe(false);
    expect(read.subject).toBe('CN=nectary node');
    expect(new Date(read.validTo).getUTCFullYear()).toBe(9999);
  });
});

describe('the certificate for browsers, which take no Ed25519', () => {
  const seed = new Uint8Array(32).fill(7);
  const made = browserCertificate(seed);

  it('has a key that comes from that of the node, is kept as it was once made, and is made anew for another key', () => {
    const read = new X509Certificate(made.cert);
    expect(read.publicKey.asymmetricKeyDetails).toMatchObject({ namedCurve: 'prime256v1' });
    expect(read.verify(read.publicKey)).toBe(true);
    expect(read.checkPrivateKey(createPrivateKey(made.key))).toBe(true);
    // A browser told to go on remembers this very certificate: its signature is another each time it is made.
    expect(browserCertificate(seed, made.cert)).toEqual(made);
    const others = browserCertificate(new Uint8Array(32).fill(8), made.cert);
    expect(others.cert).not.toBe(made.cert);
    expect(browserCertificate(seed, 'not a certificate').key).toBe(made.key);
  });

  it('is given to whoever cannot take the other, on the same port, and the machines go on seeing the key of the node', async () => {
    const clock = new VirtualClock(T0);
    const mine = ownCertificate(seed);
    const server = new NodeServer({ node: new Node(new MemoryStore(), clock, new SeededRandom(7)), clock, random: new SeededRandom(8), admitted: { projects: [project.id], donors: [donor.id] }, tls: bothCertificates(mine, made) });
    closing.push(() => server.close());
    const url = await server.listen();
    expect(await new HttpProjectLink({ url: `${url}/#${mine.pin}`, key: project }).workers()).toEqual([]);
    const seen = (sigalgs: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port: Number(new URL(url).port), rejectUnauthorized: false, sigalgs }, () => {
          const key = socket.getPeerX509Certificate()!.publicKey.export({ type: 'spki', format: 'der' });
          socket.destroy();
          resolve(`sha256//${createHash('sha256').update(key).digest('base64')}`);
        });
        socket.on('error', reject);
      });
    // The line for a new machine names both keys: which one its curl is shown depends on what it was built with.
    const pins = curlPins(made.cert, mine.cert).split(';');
    expect([await seen('ecdsa_secp256r1_sha256'), await seen('ed25519')]).toEqual(pins);
  });
});

describe('an address with the key of the node', () => {
  it('serves sessions, claims and blobs of several pieces, both ways, with nothing set up on the client', async () => {
    const { server, url } = await node();
    const link = new HttpProjectLink({ url: `${url}/#${own.pin}`, key: project });
    expect(await link.workers()).toEqual([]);
    expect(await new HttpNodeLink({ url: `${url}#${own.pin}`, key: donor }).claim('c1', OFFER)).toMatchObject({ lease: null });
    expect(await link.workers()).toMatchObject([{ donor: donor.id }]);

    const bytes = new SeededRandom(3).bytes(3 * PIECE_BYTES + 5);
    await link.putBlob(sha256Hex(bytes), bytes);
    const back: Uint8Array[] = [];
    for await (const chunk of (await link.getBlob(sha256Hex(bytes))) as AsyncIterable<Uint8Array>) back.push(chunk);
    expect(sha256Hex(new Uint8Array(Buffer.concat(back)))).toBe(sha256Hex(bytes));
    // An error of the node is still its own, not one of the line.
    await expect(link.status('0'.repeat(32))).rejects.toMatchObject({ code: 'not_found' });
    expect(server.opened).toBe(2);
  });

  it('is refused by whoever holds another key, before a byte of the call has left', async () => {
    let heard = 0;
    const impostor = createTlsServer({ cert: other.cert, key: other.key }, (socket) => {
      socket.on('data', (data) => (heard += data.length));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((done) => impostor.listen(0, '127.0.0.1', done));
    closing.push(() => new Promise((done) => impostor.close(() => done())));
    const ended = new Promise((done) => impostor.once('connection', (socket) => socket.once('close', done)));
    const url = `https://127.0.0.1:${(impostor.address() as AddressInfo).port}#${own.pin}`;
    expect(await why(new HttpProjectLink({ url, key: project }).workers())).toMatch(/^no reply: .*does not hold the key/);
    await ended;
    expect(heard).toBe(0);
  });

  it('is needed: the same node by its bare address is not trusted, before or after a client that knows the key', async () => {
    const { url } = await node();
    const bare = () => why(new HttpProjectLink({ url, key: project }).workers());
    expect(await bare()).toMatch(/^no reply/);
    await new HttpProjectLink({ url: `${url}#${own.pin}`, key: project }).workers();
    expect(await bare()).toMatch(/^no reply/);
  });

  it('shows its key to whoever asks with none, and says that nobody vouches for it; nobody there is an error', async () => {
    const { url } = await node();
    expect(await shownAt(url)).toEqual({ pin: own.pin, vouched: false });
    await expect(shownAt('https://127.0.0.1:1')).rejects.toThrow();
  });

  it('cut short, with anything else after the #, or in the clear, is refused as a mistake', () => {
    expect(readAddress('https://node.example/')).toEqual({ url: 'https://node.example', pin: null });
    expect(readAddress(`https://node.example/#${own.pin}`)).toEqual({ url: 'https://node.example', pin: own.pin });
    for (const url of [`https://node.example#${own.pin.slice(1)}`, 'https://node.example#', 'https://node.example#top', `http://127.0.0.1:7070#${own.pin}`]) {
      expect(() => new HttpSession({ url, key: project, role: 'project' }), url).toThrow(NectaryError);
    }
  });
});

describe('a line that goes wrong', () => {
  const session = (url: string, timeoutMs?: number) => new HttpSession({ url: `${url}#${own.pin}`, key: project, role: 'project', ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  const join = (url: string, timeoutMs?: number) => why(session(url, timeoutMs).join('a'.repeat(43)));

  it('nobody there, no answer in time, a redirect, an answer that is not the node’s: each is no reply', async () => {
    const gone = await answering(() => undefined);
    await closing.pop()!();
    expect(await join(gone)).toMatch(/^no reply: .*ECONNREFUSED/);
    expect(await join(await answering(() => undefined), 100)).toMatch(/^no reply: .*timeout/);
    expect(await join(await answering((_req, res) => void res.writeHead(302, { location: 'https://other.example' }).end()))).toMatch(/^no reply: .*redirect/);
    expect(await join(await answering((_req, res) => void res.writeHead(502, { 'content-type': 'text/html' }).end('<h1>')))).toMatch(/^no reply: HTTP 502/);
  });

  it('a blob cut on its way is told, never taken for a shorter one', async () => {
    const url = await answering((req, res) => {
      if (req.method === 'POST') {
        const json = req.url === '/v1/auth/challenge' ? { nonce: 'n' } : { token: 't' };
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(json));
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 1000 });
      res.write('x'.repeat(10), () => res.destroy());
    });
    const read = async () => {
      for await (const _ of await session(url).download('/v1/blobs/x')) continue;
    };
    expect(await why(read())).toMatch(/^no reply: the blob did not come whole/);
  });
});
