// `node src/cli/node.ts --listen 127.0.0.1:7070 --project <key id> --donor <key id> [--store nectary-node.db] [--plain]`
// Starts a node: the real clock and random source, a SQLite store (`:memory:` keeps nothing), the
// HTTP server. A node started again over the same file carries on with the jobs it had. Prints the URL,
// then shows donors and jobs: live on a terminal, a line per event elsewhere or with --plain.

import { DEFAULT_LEASE_MS, Node, NodeServer, SqliteStore, type Store } from '../node/index.ts';
import { isKeyId, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { fail, flags, isMain, onSignal } from './common.ts';
import { logEvents, nodeLines, nodeOverview } from './node-view.ts';
import { openLive } from './screen.ts';

export interface NodeCommand {
  host: string;
  port: number;
  projects: KeyId[];
  donors: KeyId[];
  /** A SQLite file, made if missing, or `:memory:`. */
  store: string;
  /** Called with the store before the node acts on it, to watch what it does. */
  onStore?: (store: Store) => void;
}

export async function startNode(options: NodeCommand): Promise<{ url: string; node: Node; store: Store; stop: () => Promise<void> }> {
  const store = new SqliteStore(options.store);
  options.onStore?.(store);
  const node = new Node(store, systemClock, systemRandom);
  node.recover();
  const stopPruning = node.startPruning();
  const server = new NodeServer({
    node,
    clock: systemClock,
    random: systemRandom,
    admitted: { projects: options.projects, donors: options.donors },
  });
  const url = await server.listen(options.port, options.host);
  return {
    url,
    node,
    store,
    stop: async () => {
      stopPruning();
      await server.close();
      store.close();
    },
  };
}

async function main(argv: string[]): Promise<void> {
  const values = flags(argv, {
    listen: { type: 'string', default: '127.0.0.1:7070' },
    project: { type: 'string', multiple: true, default: [] },
    donor: { type: 'string', multiple: true, default: [] },
    store: { type: 'string', default: 'nectary-node.db' },
    plain: { type: 'boolean', default: false },
  });
  const match = /^(.+):(\d+)$/.exec(values.listen);
  if (match === null) fail('--listen takes host:port');
  const keys = [...values.project, ...values.donor];
  const bad = keys.find((key) => !isKeyId(key));
  if (bad !== undefined) fail(`not a key id: ${bad}`);
  const live = openLive(systemClock, values.plain);
  const { url, node, store, stop } = await startNode({
    host: match[1]!,
    port: Number(match[2]),
    projects: values.project,
    donors: values.donor,
    store: values.store,
    onStore: (opened) => logEvents(opened, live.log),
  });
  onSignal(() => {
    live.stop();
    return stop();
  });
  process.stdout.write(`nectary node listening on ${url}\n`);
  live.show(({ height }) =>
    nodeLines({ url, overview: nodeOverview(node, store, values.donor), log: live.log, now_ms: systemClock.nowMs(), online_ms: DEFAULT_LEASE_MS }, height),
  );
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
