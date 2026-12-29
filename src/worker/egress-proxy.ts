// The HTTP proxy a job in a container reaches the internet through. It runs in the worker's process,
// outside the container, and lets through only the hosts it was given, and never to an address of
// the worker's machine or of its networks: the address is looked up here, checked, and that same one
// is connected to, so a name that points inside is no way in.
//
// `CONNECT host:port` for everything encrypted, and plain `http://` requests passed on.

import { lookup as dnsLookup } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { BlockList, connect, isIPv6, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pipeline, type Duplex } from 'node:stream';
import type { Clock } from '../ports.ts';
import { withoutHop } from './headers.ts';
import { join } from './relay.ts';

export interface EgressProxyOptions {
  clock: Clock;
  /** Host names, exact. */
  hosts: Iterable<string>;
  /** Told of each connection refused, and why. */
  onRefused?: (host: string, why: string) => void;
  /** The addresses of a name. Default: the worker's own resolver. */
  lookup?: (host: string) => Promise<string[]>;
  /** Whether an address may be connected to. Default: public ones that are not this machine's. */
  reachable?: (address: string) => boolean;
  /** Answers what is asked of this port itself, not through it: an agent CLI's provider lives here. */
  own?: (req: IncomingMessage, res: ServerResponse) => void;
}

/** How long one address may take to answer before the next is tried. */
const CONNECT_MS = 20_000;

const NOT_PUBLIC_4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
];
/** Within 2000::/3, the only public space: documentation, and what carries an IPv4 address inside. */
const NOT_PUBLIC_6: Array<[string, number]> = [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
];

const blocked4 = new BlockList();
for (const [net, bits] of NOT_PUBLIC_4) blocked4.addSubnet(net, bits, 'ipv4');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new BlockList();
for (const [net, bits] of NOT_PUBLIC_6) blocked6.addSubnet(net, bits, 'ipv6');

/** Neither private, nor of this machine or link, nor reserved. */
export function isPublicAddress(address: string): boolean {
  if (isIPv6(address)) return global6.check(address, 'ipv6') && !blocked6.check(address, 'ipv6');
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(address) && !blocked4.check(address, 'ipv4');
}

/** A machine with a public address of its own is not reached through it either. */
function notThisMachine(address: string): boolean {
  return !Object.values(networkInterfaces()).some((list) => list?.some((own) => own.address === address));
}

type Dialled = { socket: Socket } | { status: 403 | 502; why: string };

export class EgressProxy {
  private readonly clock: Clock;
  private readonly hosts: Set<string>;
  private readonly onRefused: (host: string, why: string) => void;
  private readonly lookup: (host: string) => Promise<string[]>;
  private readonly reachable: (address: string) => boolean;
  private readonly own: EgressProxyOptions['own'];
  private readonly server = createServer((req, res) => void this.forward(req, res));
  private readonly open = new Set<Duplex>();
  private closed = false;

  constructor(options: EgressProxyOptions) {
    this.clock = options.clock;
    this.hosts = new Set([...options.hosts].map(plainName));
    this.own = options.own;
    this.onRefused = options.onRefused ?? (() => undefined);
    this.lookup = options.lookup ?? (async (host) => (await dnsLookup(host, { all: true })).map(({ address }) => address));
    this.reachable = options.reachable ?? ((address) => isPublicAddress(address) && notThisMachine(address));
    this.server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => void this.tunnel(req, client, head));
    this.server.on('clientError', (_error, client: Duplex) => client.destroy());
  }

  /** One connection of the job's. */
  accept(client: Duplex): void {
    if (this.closed) {
      client.destroy();
      return;
    }
    this.keep(client);
    this.server.emit('connection', client);
  }

  /** Cuts every connection. */
  close(): void {
    this.closed = true;
    for (const stream of [...this.open]) stream.destroy();
  }

  private keep(stream: Duplex): void {
    this.open.add(stream);
    stream.on('close', () => this.open.delete(stream));
    stream.on('error', () => undefined);
  }

  private async tunnel(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    const target = /^(.+):(\d{1,5})$/.exec(req.url ?? '');
    const dialled: Dialled = target === null ? { status: 403, why: 'not a host and a port' } : await this.dial(target[1]!, Number(target[2]));
    if ('why' in dialled) {
      const body = `nectary: ${dialled.why}\n`;
      client.end(`HTTP/1.1 ${dialled.status} ${dialled.status === 403 ? 'Forbidden' : 'Bad Gateway'}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) dialled.socket.write(head);
    join(client, dialled.socket);
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.own !== undefined && req.url?.startsWith('/') === true) return this.own(req, res);
    const url = URL.canParse(req.url ?? '') ? new URL(req.url!) : null;
    const answer = (status: number, why: string): void => {
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
      res.end(`nectary: ${why}\n`);
    };
    if (url === null || url.protocol !== 'http:') return answer(400, 'this is a proxy: it takes http:// URLs and CONNECT');
    const dialled = await this.dial(url.hostname, url.port === '' ? 80 : Number(url.port));
    if ('why' in dialled) return answer(dialled.status, dialled.why);
    const headers: OutgoingHttpHeaders = { ...withoutHop(req.headers), host: url.host };
    // A body of a length nobody said is sent on the same way.
    if (req.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = 'chunked';
    const onward = httpRequest({ createConnection: () => dialled.socket, method: req.method, path: `${url.pathname}${url.search}`, headers });
    onward.on('response', (reply) => {
      res.writeHead(reply.statusCode ?? 502, withoutHop(reply.headers));
      pipeline(reply, res, () => dialled.socket.destroy());
    });
    onward.on('error', (error) => answer(502, `${url.hostname}: ${error.message}`));
    res.on('close', () => dialled.socket.destroy());
    req.pipe(onward);
  }

  private async dial(named: string, port: number): Promise<Dialled> {
    const host = plainName(named);
    const refuse = (why: string): Dialled => {
      this.onRefused(host, why);
      return { status: 403, why };
    };
    if (!this.hosts.has(host)) return refuse(`${host} is not among the hosts this job may reach`);
    if (port < 1 || port > 65_535) return refuse(`${host}: no such port`);
    let addresses: string[];
    try {
      addresses = await this.lookup(host);
    } catch (thrown) {
      return { status: 502, why: `${host}: ${messageOf(thrown)}` };
    }
    const allowed = addresses.filter((address) => this.reachable(address));
    if (allowed.length === 0) return refuse(`${host} leads to no public address`);
    let last = '';
    for (const address of allowed) {
      if (this.closed) break;
      try {
        return { socket: await this.connect(address, port) };
      } catch (thrown) {
        last = messageOf(thrown);
      }
    }
    return { status: 502, why: `could not connect to ${host}: ${last}` };
  }

  private connect(address: string, port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: address, port, allowHalfOpen: true });
      this.keep(socket);
      const cancel = this.clock.after(CONNECT_MS, () => socket.destroy(new Error(`no answer in ${CONNECT_MS / 1000} s`)));
      socket.once('connect', () => {
        cancel();
        resolve(socket);
      });
      socket.once('error', (error) => {
        cancel();
        reject(error);
      });
      socket.once('close', () => {
        cancel();
        reject(new Error('closed'));
      });
    });
  }
}

function plainName(host: string): string {
  return host.toLowerCase().replace(/\.$/, '');
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}
