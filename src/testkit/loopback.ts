// Real sockets on 127.0.0.1 under a virtual clock. The clock must not fire a timer while a request
// is still on its way, or time would pass that the call never saw; nor wait for a long poll that
// is itself waiting for time. So the loopback counts requests in flight, the node server counts the
// long polls parked on its clock, and the clock moves only when the two are equal.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Fetch } from '../worker/index.ts';
import type { NodeServer } from '../node/index.ts';

/** A request still in flight after this many event-loop turns is a hang, not a slow socket. */
const MAX_TURNS = 200_000;
const CALL_HEADER = 'x-loopback-call';

export class Loopback {
  url = '';
  /** The node server requests go to; set once the node exists. */
  target: NodeServer | null = null;
  private inFlight = 0;
  /** Calls their caller hung up on, until the node has seen the line close. */
  private leaving = 0;
  private calls = 0;
  /** What to do when the line of a call that reached the server closes, by the number of the call. */
  private readonly lines = new Map<string, () => void>();
  private server: Server | null = null;

  /** Counts every call from the moment it is sent until its reply body is read or it fails. */
  readonly fetch: Fetch = async (url, init) => {
    this.inFlight += 1;
    const call = String((this.calls += 1));
    try {
      const response = await globalThis.fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), [CALL_HEADER]: call } });
      const body = await response.arrayBuffer();
      return new Response(response.status === 204 ? null : body, { status: response.status, headers: response.headers });
    } catch (thrown) {
      if (init.signal?.aborted === true && this.lines.has(call)) {
        this.leaving += 1;
        this.lines.set(call, () => {
          this.leaving -= 1;
        });
      }
      throw thrown;
    } finally {
      this.inFlight -= 1;
    }
  };

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      if (this.target === null) {
        res.writeHead(503).end();
        return;
      }
      const call = String(req.headers[CALL_HEADER]);
      this.lines.set(call, () => undefined);
      res.once('close', () => {
        // A turn later: by then the node has let go of what it held for that line.
        setImmediate(() => {
          this.lines.get(call)?.();
          this.lines.delete(call);
        });
      });
      void this.target.handle(req, res);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /**
   * Resolves once every request in flight is either answered or parked on the node's clock: true
   * when it had to wait for that, false when it was so already.
   */
  async quiet(): Promise<boolean> {
    let turn = 0;
    for (; this.leaving > 0 || this.inFlight > (this.target?.parked ?? 0); turn += 1) {
      if (turn >= MAX_TURNS) throw new Error(`${this.inFlight + this.leaving} request(s) still in flight on loopback`);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return turn > 0;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
}
