// The listener of a page that is open to a network and has no node beside it: over TLS and nothing else, since a password
// goes through it. Whoever has not been let in learns that it is there, and no more.

import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { ERROR_CODES, errorToWire, NectaryError, utf8 } from '../protocol/index.ts';
import type { FrontPage } from './front-page.ts';
import { closeServer, openServer, parseJson, readBody, send, target } from './http-common.ts';
import type { NodeTls } from './own-certificate.ts';
import { BODY_MS, MAX_BODY_BYTES, MAX_CONNECTIONS } from './page.ts';

const NO_ORIGINS: ReadonlySet<string> = new Set();

export interface FrontServerOptions {
  page: FrontPage;
  tls: NodeTls;
  /** Told of what failed inside, which whoever called is not. */
  onProblem: (text: string) => void;
}

export class FrontServer {
  private readonly options: FrontServerOptions;
  private server: Server | null = null;

  constructor(options: FrontServerOptions) {
    this.options = options;
  }

  /** Resolves with the port. Port 0 takes a free one. */
  async listen(port: number, host: string): Promise<number> {
    const server = createServer({ headersTimeout: BODY_MS, requestTimeout: BODY_MS, ...this.options.tls, minVersion: 'TLSv1.2' }, (req, res) => void this.handle(req, res));
    server.maxConnections = MAX_CONNECTIONS;
    // One that connects and says nothing would keep its place from the others.
    server.timeout = 2 * BODY_MS;
    const at = await openServer(server, port, host);
    this.server = server;
    return at;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    await closeServer(server);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const { pathname } = target(req.url ?? '/');
      const { type, body, headers } = await this.options.page.answer(req, pathname, NO_ORIGINS, async () => parseJson(await readBody(req, MAX_BODY_BYTES, BODY_MS)));
      send(res, 200, type, typeof body === 'string' ? utf8(body) : body, headers);
    } catch (thrown) {
      if (!(thrown instanceof NectaryError)) this.options.onProblem(`its page failed on a call: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
      const error = thrown instanceof NectaryError ? thrown : new NectaryError('internal', 'it failed on this call, and its log says why');
      send(res, ERROR_CODES[error.code].http, 'application/json', utf8(JSON.stringify(errorToWire(error))));
    }
    if (!req.complete) req.destroy();
  }
}
