// The way out of a container, without a container: the relay as the program it is, on this machine's
// Node, tied by its pipes to the proxy, and servers on loopback standing for the internet.

import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EgressProxy, isPublicAddress, Mux, type EgressProxyOptions } from '../../src/worker/index.ts';
import { sha256Hex } from '../../src/protocol/index.ts';
import { systemClock } from '../../src/runtime/index.ts';
import { SeededRandom } from '../../src/testkit/index.ts';

const RELAY = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'worker', 'relay.ts'), 'utf8');

const children: ChildProcess[] = [];
const servers: Array<Server | TcpServer> = [];
const proxies: EgressProxy[] = [];
afterEach(() => {
  for (const proxy of proxies.splice(0)) proxy.close();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const server of servers.splice(0)) server.close();
});

/** The port a job would be told of, tied to a proxy for `hosts`. */
async function wayOut(options: Partial<EgressProxyOptions> & { hosts: string[] }) {
  const child = spawn(process.execPath, ['--input-type=module-typescript', '--eval', `${RELAY}\nserve();`], { stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(child);
  const refused: string[] = [];
  const proxy = new EgressProxy({ clock: systemClock, lookup: async () => ['127.0.0.1'], reachable: () => true, onRefused: (host, why) => refused.push(`${host}: ${why}`), ...options });
  proxies.push(proxy);
  const port = await new Promise<number>((resolve) => new Mux(child.stdout!, child.stdin!, { stream: (stream) => proxy.accept(stream), ready: resolve }));
  return { port, refused, child, proxy };
}

async function web(handler: RequestListener): Promise<{ port: number; seen: IncomingMessage[] }> {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, seen };
}

async function tcp(handler: (socket: Socket) => void): Promise<number> {
  const server = createTcpServer({ allowHalfOpen: true }, handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** A plain request through the proxy, as `http_proxy` makes one. */
function get(proxyPort: number, url: string, options: { method?: string; headers?: Record<string, string>; body?: string[] } = {}): Promise<{ status: number; text: string; headers: IncomingMessage['headers'] }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: proxyPort, path: url, method: options.method ?? 'GET', headers: { host: new URL(url).host, ...options.headers }, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString(), headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    for (const part of options.body ?? []) req.write(part);
    req.end();
  });
}

/** `CONNECT target`; the socket once the proxy agreed, or the status it refused with. */
function tunnel(proxyPort: number, target: string): Promise<Socket | number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target, agent: false });
    req.on('connect', (res, socket, head) => {
      // What the far end said at once may come along with the proxy's answer.
      if (head.length > 0) socket.unshift(head);
      resolve(res.statusCode === 200 ? socket : (socket.destroy(), res.statusCode!));
    });
    req.on('error', reject);
    req.end();
  });
}

function readAll(socket: Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', reject);
  });
}

describe('which addresses are public', () => {
  it.each(['1.1.1.1', '140.82.121.3', '172.15.255.255', '172.32.0.1', '2606:4700::1111', '2a00:1450:4003:80f::200e'])('%s is', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '127.9.9.9', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '192.0.0.8',
    '198.18.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fe80::1', 'fd00::1', 'fc00::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
    '64:ff9b::a00:1', '2002:7f00:1::', '2001:0:1::', '2001:db8::1', 'not an address', '',
  ])('%s is not', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('the way out of a container', { timeout: 30_000 }, () => {
  it('passes plain requests on, bodies and answers included, without the headers meant for the proxy', async () => {
    const site = await web((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => res.writeHead(201, { 'x-site': 'yes' }).end(`${req.method} ${req.url} ${Buffer.concat(chunks).toString()}`));
    });
    const out = await wayOut({ hosts: ['files.example'] });
    const answer = await get(out.port, `http://files.example:${site.port}/a/b?c=1`, { method: 'POST', headers: { 'proxy-authorization': 'Basic x', 'x-mine': '1' }, body: ['one ', 'two'] });
    expect(answer).toMatchObject({ status: 201, text: 'POST /a/b?c=1 one two', headers: { 'x-site': 'yes' } });
    expect(site.seen[0]!.headers).toMatchObject({ host: `files.example:${site.port}`, 'x-mine': '1' });
    expect(site.seen[0]!.headers).not.toHaveProperty('proxy-authorization');
  });

  it('names the host asked for to the site, whatever the request\'s own host header says', async () => {
    const site = await web((_req, res) => res.end('ok'));
    const out = await wayOut({ hosts: ['files.example'] });
    await get(out.port, `http://files.example:${site.port}/`, { headers: { host: 'inside.example' } });
    expect(site.seen[0]!.headers.host).toBe(`files.example:${site.port}`);
  });

  it('carries megabytes both ways at once in several tunnels, byte for byte', async () => {
    const echo = await tcp((socket) => socket.pipe(socket));
    const out = await wayOut({ hosts: ['files.example'] });
    const random = new SeededRandom(44);
    const sent = [1, 2, 3].map(() => Buffer.from(random.bytes(3 * 1024 * 1024 + 17)));
    const back = await Promise.all(
      sent.map(async (bytes) => {
        const socket = (await tunnel(out.port, `files.example:${echo}`)) as Socket;
        const all = readAll(socket);
        socket.end(bytes);
        return all;
      }),
    );
    expect(back.map((bytes) => sha256Hex(bytes))).toEqual(sent.map((bytes) => sha256Hex(bytes)));
  });

  it('a tunnel nobody reads does not hold up another', async () => {
    const flood = await tcp((socket) => {
      socket.on('error', () => undefined);
      const more = (): void => {
        while (socket.write(Buffer.alloc(65_536))) if (socket.destroyed) return;
      };
      socket.on('drain', more);
      more();
    });
    const hello = await tcp((socket) => socket.end('hello'));
    const out = await wayOut({ hosts: ['files.example'] });
    const stuck = (await tunnel(out.port, `files.example:${flood}`)) as Socket;
    stuck.pause();
    const other = (await tunnel(out.port, `files.example:${hello}`)) as Socket;
    expect((await readAll(other)).toString()).toBe('hello');
    stuck.destroy();
  });

  it('refuses a host not listed, and connects to nothing for it', async () => {
    const site = await web((_req, res) => res.end('ok'));
    const looked: string[] = [];
    const out = await wayOut({ hosts: ['files.example'], lookup: async (host) => (looked.push(host), ['127.0.0.1']) });
    for (const host of ['other.example', 'sub.files.example', 'files.example.evil.example', 'localhost', '127.0.0.1', '[::1]']) {
      expect(await tunnel(out.port, `${host}:${site.port}`), host).toBe(403);
      expect((await get(out.port, `http://${host}:${site.port}/`)).status, host).toBe(403);
    }
    expect(looked).toEqual([]);
    expect(site.seen).toEqual([]);
    expect(out.refused[0]).toMatch(/other\.example is not among the hosts this job may reach/);
    // The same host written in another way is the same host.
    expect((await get(out.port, `http://FILES.example.:${site.port}/`)).status).toBe(200);
  });

  it('refuses a listed name that leads inside: this machine, its networks, the cloud\'s own address', async () => {
    const site = await web((_req, res) => res.end('secret'));
    for (const address of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '::1', '::ffff:127.0.0.1']) {
      const out = await wayOut({ hosts: ['files.example'], lookup: async () => [address], reachable: isPublicAddress });
      expect(await tunnel(out.port, `files.example:${site.port}`), address).toBe(403);
      expect(await get(out.port, `http://files.example:${site.port}/`), address).toMatchObject({ status: 403, text: expect.stringMatching(/leads to no public address/) });
    }
    expect(site.seen).toEqual([]);
  });

  it('connects to the address it checked: a name that changes between the two gains nothing', async () => {
    const site = await web((_req, res) => res.end('ok'));
    const checked: string[] = [];
    let turn = 0;
    // First a good address, then a bad one, as a name set to one's own server would answer.
    const lookup = async (): Promise<string[]> => [turn++ === 0 ? '127.0.0.1' : '10.0.0.5'];
    const out = await wayOut({ hosts: ['files.example'], lookup, reachable: (address) => (checked.push(address), address === '127.0.0.1') });
    expect((await get(out.port, `http://files.example:${site.port}/`)).text).toBe('ok');
    expect([turn, checked]).toEqual([1, ['127.0.0.1']]);
    expect((await get(out.port, `http://files.example:${site.port}/`)).status).toBe(403);
  });

  it('says so when a host does not answer or has no address', async () => {
    const unused = await tcp(() => undefined);
    await new Promise((resolve) => servers.pop()!.close(resolve));
    const out = await wayOut({ hosts: ['files.example', 'none.example'], lookup: async (host) => (host === 'none.example' ? Promise.reject(new Error('ENOTFOUND')) : ['127.0.0.1']) });
    expect(await get(out.port, `http://files.example:${unused}/`)).toMatchObject({ status: 502, text: expect.stringMatching(/could not connect to files\.example/) });
    expect(await tunnel(out.port, `none.example:443`)).toBe(502);
    expect(await get(out.port, `https://files.example/`)).toMatchObject({ status: 400 });
  });

  it('is shut with the run: open tunnels are cut, and the relay ends with its pipe', async () => {
    const quiet = await tcp((socket) => void socket.on('error', () => undefined));
    const out = await wayOut({ hosts: ['files.example'] });
    const socket = (await tunnel(out.port, `files.example:${quiet}`)) as Socket;
    const cut = new Promise((resolve) => socket.on('close', resolve).on('error', () => undefined));
    const ended = new Promise((resolve) => out.child.on('exit', resolve));
    socket.resume();
    out.proxy.close();
    await cut;
    out.child.stdin!.end();
    expect(await ended).toBe(0);
    await expect(new Promise((resolve, reject) => connect(out.port, '127.0.0.1', () => resolve('open')).on('error', reject))).rejects.toThrow();
  });
});
