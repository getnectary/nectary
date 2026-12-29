// The proxy that keeps a provider's key out of a container, over loopback, with a fake provider.

import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialProxy } from '../../src/worker/index.ts';

const KEY = 'the-real-key';
const TOKEN = 'a'.repeat(64);
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) (server.closeAllConnections(), server.close());
});

async function listen(handler: (req: IncomingMessage, res: import('node:http').ServerResponse) => void): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

interface Seen {
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

async function setup(path = '/anthropic', answer = (_req: IncomingMessage, res: import('node:http').ServerResponse): void => void res.end('hello')) {
  const seen: Seen[] = [];
  const provider = await listen((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      seen.push({ url: req.url!, headers: req.headers, body });
      answer(req, res);
    });
  });
  const proxy = new CredentialProxy({ provider: `http://127.0.0.1:${provider}${path}`, credential: KEY, token: TOKEN });
  const port = await listen((req, res) => proxy.handle(req, res));
  const ask = (headers: Record<string, string>, url = '/v1/messages', body = 'question') =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method: 'POST', path: url, headers, agent: false }, (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => (text += chunk.toString()));
        res.on('end', () => resolve({ status: res.statusCode!, text }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
  return { seen, proxy, ask, provider };
}

describe('credential proxy', () => {
  it('puts the real key where the run put its token, and passes the rest on', async () => {
    const { seen, ask, provider } = await setup();
    expect(await ask({ 'x-api-key': TOKEN, 'anthropic-version': '1' }, '/v1/messages?beta=true')).toEqual({ status: 200, text: 'hello' });
    expect(await ask({ authorization: `Bearer ${TOKEN}` })).toMatchObject({ status: 200 });
    expect(seen[0]).toMatchObject({ url: '/anthropic/v1/messages?beta=true', body: 'question', headers: { 'x-api-key': KEY, 'anthropic-version': '1', host: `127.0.0.1:${provider}` } });
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(seen[1]!.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    expect(JSON.stringify(seen)).not.toContain(TOKEN);
  });

  it('drops any other key or cookie the caller adds', async () => {
    const { seen, ask } = await setup();
    await ask({ 'x-api-key': TOKEN, authorization: 'Bearer mine', cookie: 'a=b' });
    expect(seen[0]!.headers).toMatchObject({ 'x-api-key': KEY });
    expect(seen[0]!.headers).not.toHaveProperty('authorization');
    expect(seen[0]!.headers).not.toHaveProperty('cookie');
  });

  it('refuses no token, another run\'s, and one that names another host: none reaches the provider', async () => {
    const { seen, ask } = await setup();
    for (const headers of [{}, { 'x-api-key': 'b'.repeat(64) }, { 'x-api-key': KEY }, { authorization: `Basic ${TOKEN}` }, { 'x-api-key': '' }] as Array<Record<string, string>>) {
      expect((await ask(headers)).status).toBe(401);
    }
    expect((await ask({ 'x-api-key': TOKEN, host: 'other.example' })).status).toBe(403);
    expect((await ask({ 'x-api-key': TOKEN }, 'http://other.example/v1')).status).toBe(400);
    expect(seen).toEqual([]);
  });

  it('keeps every path under the provider\'s own', async () => {
    const { seen, ask } = await setup();
    for (const path of ['/../admin', '/%2e%2e/admin', '//other.example/admin']) await ask({ 'x-api-key': TOKEN }, path);
    expect(seen.map(({ url }) => url)).toEqual(['/anthropic/admin', '/anthropic/admin', '/anthropic//other.example/admin']);
  });

  it('passes a redirect on and does not follow it with the key', async () => {
    const elsewhere: string[] = [];
    const other = await listen((req, res) => (elsewhere.push(req.url!), res.end()));
    const { ask } = await setup('', (_req, res) => void res.writeHead(302, { location: `http://127.0.0.1:${other}/` }).end());
    expect((await ask({ 'x-api-key': TOKEN })).status).toBe(302);
    expect(elsewhere).toEqual([]);
  });

  it('once the run is over its token opens nothing, and an answer on its way is cut', async () => {
    const { seen, ask, proxy } = await setup('', (_req, res) => void res.write('part'));
    const cut = ask({ 'x-api-key': TOKEN }).then(({ status }) => (status === 200 ? 'whole' : 'cut'), () => 'cut');
    while (seen.length === 0) await new Promise((resolve) => setImmediate(resolve));
    proxy.close();
    expect(await cut).toBe('cut');
    expect((await ask({ 'x-api-key': TOKEN })).status).toBe(401);
    expect(seen).toHaveLength(1);
  });

  it('answers a WebSocket request so that the CLI goes on without one', async () => {
    const { seen, ask } = await setup();
    expect((await ask({ 'x-api-key': TOKEN, connection: 'Upgrade', upgrade: 'websocket' })).status).toBe(426);
    expect(seen).toEqual([]);
  });

  it('a provider that does not answer is a 502, not a hang', async () => {
    const proxy = new CredentialProxy({ provider: 'http://127.0.0.1:1', credential: KEY, token: TOKEN });
    const port = await listen((req, res) => proxy.handle(req, res));
    const reply = await fetch(`http://127.0.0.1:${port}/v1`, { headers: { 'x-api-key': TOKEN } });
    expect(reply.status).toBe(502);
    expect(await reply.text()).not.toContain(KEY);
  });
});
