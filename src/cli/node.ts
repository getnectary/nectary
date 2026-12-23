// `node src/cli/node.ts --listen 127.0.0.1:7070 --project <key id> --donor <key id> [--store nectary-node.db] [--plain]
//   [--tls-cert cert.pem --tls-key key.pem] [--public-url https://node.example]`
// `--admitted keys.json` in place of --project and --donor: {"projects": [...], "donors": [...]}, read
// again while the node runs, so a key is let in or taken out with no restart. Taken out: its sessions
// end, a project's queued jobs wait, a donor's jobs go to another.
// `--public-url`: how donors and bridges reach it, when that is not the address it listens on (a name, a
// proxy in front). Repeat it for more than one. A client signs in to the URL it was given and no other.
// Off loopback it needs a certificate: plain HTTP is for this machine only, or for a proxy on it that
// speaks TLS to the rest. Clients check it as any https client does; for a certificate authority of
// your own, start them with NODE_EXTRA_CA_CERTS=<ca.pem>.
// `--in-container`: the network it listens on is a container's, so plain HTTP on 0.0.0.0 is no fault: which port is
// published, and what speaks TLS in front, is said outside. docs/node-image.md
// `--page 127.0.0.1:7080 --page-file page.json`: a page to run the node from, for this machine only. The file
// keeps its token and where it listens.
// Starts a node: the real clock and random source, a SQLite store (`:memory:` keeps nothing), the
// HTTP server. A node started again over the same file carries on with the jobs it had. Prints the URL,
// then shows donors and jobs: live on a terminal, a line per event elsewhere or with --plain.

import { readFileSync } from 'node:fs';
import { type Admitted, DEFAULT_LEASE_MS, isLoopback, Node, NodeServer, SqliteStore, type Invitations, type Store } from '../node/index.ts';
import { WatchedFile } from '../donor/index.ts';
import { isKeyId, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { FileInvitations, parseAdmitted, type AdmittedFile } from './admitted.ts';
import { fail, flags, isMain, onCrash, onSignal, type Options } from './common.ts';
import { pageServer, tokenIn, writeAccess } from './node-page.ts';
import { logEvents, nodeLines, nodeOverview } from './node-view.ts';
import { openLive } from './screen.ts';

export interface NodeCommand {
  host: string;
  port: number;
  projects: KeyId[];
  donors: KeyId[];
  /** Asked on a period for the keys the operator changed it to, or null. */
  newAdmitted?: () => Admitted | null;
  admittedEveryMs?: number;
  /** A SQLite file, made if missing, or `:memory:`. */
  store: string;
  tls?: { cert: string; key: string };
  publicUrls?: string[];
  invitations?: Invitations;
  invitedOnly?: boolean;
  inContainer?: boolean;
  /** Most bytes of inputs and results kept for all the projects together. */
  maxNodeBytes?: number;
  /** Called with the store before the node acts on it, to watch what it does. */
  onStore?: (store: Store) => void;
  onProblem?: (text: string) => void;
}

const DEFAULT_ADMITTED_EVERY_MS = 5_000;

export interface StartedNode {
  url: string;
  node: Node;
  store: Store;
  /** Asks for new keys now, not at the next period. */
  takeUp: () => void;
  stop: () => Promise<void>;
}

export async function startNode(options: NodeCommand): Promise<StartedNode> {
  const store = new SqliteStore(options.store);
  options.onStore?.(store);
  const node = new Node(store, systemClock, systemRandom, {
    ...(options.maxNodeBytes === undefined ? {} : { maxNodeBytes: options.maxNodeBytes }),
    ...(options.onProblem === undefined ? {} : { onProblem: options.onProblem }),
  });
  node.recover();
  // A key taken out while the node was down is out from the start.
  node.admit(options);
  const stopPruning = node.startPruning();
  const server = new NodeServer({
    node,
    clock: systemClock,
    random: systemRandom,
    admitted: { projects: options.projects, donors: options.donors },
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    ...(options.publicUrls === undefined ? {} : { publicUrls: options.publicUrls }),
    ...(options.invitations === undefined ? {} : { invitations: options.invitations }),
    ...(options.invitedOnly === undefined ? {} : { invitedOnly: options.invitedOnly }),
    ...(options.inContainer === undefined ? {} : { inContainer: options.inContainer }),
    ...(options.onProblem === undefined ? {} : { onProblem: options.onProblem }),
  });
  const url = await server.listen(options.port, options.host);
  const { newAdmitted, admittedEveryMs = DEFAULT_ADMITTED_EVERY_MS } = options;
  let stopLooking = (): void => undefined;
  const takeUp = (): void => {
    const next = newAdmitted?.() ?? null;
    if (next === null) return;
    server.admit(next);
    node.admit(next);
  };
  const look = (): void => {
    takeUp();
    stopLooking = systemClock.after(admittedEveryMs, look);
  };
  if (newAdmitted !== undefined) stopLooking = systemClock.after(admittedEveryMs, look);
  return {
    url,
    node,
    store,
    takeUp,
    stop: async () => {
      stopLooking();
      stopPruning();
      await server.close();
      store.close();
    },
  };
}

export const OPTIONS = {
  listen: { type: 'string', default: '127.0.0.1:7070', value: '<host:port>', help: 'address to listen on (default 127.0.0.1:7070)' },
  project: { type: 'string', multiple: true, default: [], value: '<key id>', help: 'a project to let in, repeatable' },
  donor: { type: 'string', multiple: true, default: [], value: '<key id>', help: 'a donor to let in, repeatable' },
  store: { type: 'string', default: 'nectary-node.db', value: '<file>', help: 'SQLite file of the jobs, or :memory: to keep nothing (default nectary-node.db)' },
  admitted: { type: 'string', value: '<file>', help: 'JSON file of the keys let in, read again while running; replaces --project and --donor' },
  'admitted-every-ms': { type: 'string', value: '<ms>', help: `how often the --admitted file is read again (default ${DEFAULT_ADMITTED_EVERY_MS})` },
  'invited-only': { type: 'boolean', default: false, help: 'refuse a key that comes with no invitation, and do not show it as waiting' },
  'in-container': { type: 'boolean', default: false, help: 'it runs in a container: plain HTTP on 0.0.0.0 is allowed, and who reaches it is up to what publishes its ports' },
  'max-gb': { type: 'string', value: '<n>', help: 'most that the inputs and results of all projects may take together (default no limit but the 10 GB of each)' },
  page: { type: 'string', value: '<host:port>', help: 'a page to run the node from, on this machine only, with --page-file; "off" for none' },
  'page-file': { type: 'string', value: '<file>', help: "where the page's address and token are kept, made if missing" },
  plain: { type: 'boolean', default: false, help: 'print a line per event instead of the live screen' },
  'public-url': { type: 'string', multiple: true, default: [], value: '<url>', help: 'URL donors and bridges reach the node at, if not the listen address, repeatable' },
  'tls-cert': { type: 'string', value: '<file>', help: 'TLS certificate, with --tls-key; required to listen off loopback' },
  'tls-key': { type: 'string', value: '<file>', help: 'private key of --tls-cert' },
} as const satisfies Options;

export async function main(argv: string[]): Promise<void> {
  const values = flags(argv, OPTIONS, 'node src/cli/node.ts');
  const match = /^(.+):(\d+)$/.exec(values.listen);
  if (match === null) fail('--listen takes host:port');
  const keys = [...values.project, ...values.donor];
  const bad = keys.find((key) => !isKeyId(key));
  if (bad !== undefined) fail(`not a key id: ${bad}`);
  // Both would leave a key in that its file no longer names.
  if (values.admitted !== undefined && keys.length > 0) fail('--admitted takes the place of --project and --donor: give the keys in one place');
  const { 'tls-cert': cert, 'tls-key': certKey } = values;
  if ((cert === undefined) !== (certKey === undefined)) fail('--tls-cert and --tls-key go together');
  const inContainer = values['in-container'];
  if (cert === undefined && !isLoopback(match[1]!) && !inContainer) {
    fail(`--listen ${values.listen}: plain HTTP would show every token and file to the network: give --tls-cert and --tls-key, or listen on 127.0.0.1 behind a proxy that speaks TLS`);
  }
  const page = values.page === undefined || values.page === 'off' ? null : /^(.+):(\d+)$/.exec(values.page);
  if (page === null && values.page !== undefined && values.page !== 'off') fail('--page takes host:port, or off');
  if (page !== null && !isLoopback(page[1]!) && !inContainer) fail(`--page ${values.page}: it is for this machine only; from another one, reach it through SSH`);
  const pageFile = values['page-file'];
  if (page !== null && pageFile === undefined) fail('--page needs --page-file');
  const publicUrls = values['public-url'];
  const notUrl = publicUrls.find((url) => !/^https?:\/\/[^/]/.test(url) || !URL.canParse(url));
  if (notUrl !== undefined) fail(`--public-url: not an http(s) URL: ${notUrl}`);
  if (/^(0\.0\.0\.0|\[?::\]?)$/.test(match[1]!) && publicUrls.length === 0) {
    fail(`--listen ${values.listen} is every address of this machine and the name of none: give --public-url, the URL donors and bridges are given`);
  }
  const maxGb = values['max-gb'] === undefined ? undefined : Number(values['max-gb']);
  if (maxGb !== undefined && !(maxGb > 0 && Number.isFinite(maxGb))) fail(`--max-gb takes a number of gigabytes, not ${values['max-gb']}`);
  const live = openLive(systemClock, values.plain);
  onCrash(() => live.stop());
  let file: WatchedFile<AdmittedFile> | null = null;
  const path = values.admitted;
  if (path !== undefined) {
    try {
      file = new WatchedFile({
        name: path,
        what: 'list of keys',
        read: () => readFileSync(path, 'utf8'),
        parse: parseAdmitted,
        say: (line) => live.log.add(systemClock.nowMs(), line),
      });
    } catch (error) {
      fail(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const admitted = (): AdmittedFile => file?.current ?? { projects: values.project, donors: values.donor, invitations: [] };
  const say = (line: string): void => live.log.add(systemClock.nowMs(), line);
  // The node is started with them, and they have it take up what they change.
  let takeUpNow = (): void => undefined;
  const invitations = path === undefined ? null : new FileInvitations({ file: path, clock: systemClock, now: admitted, takeUp: () => takeUpNow(), say });
  const invitedOnly = values['invited-only'];
  const { url, node, store, takeUp, stop } = await startNode({
    host: match[1]!,
    port: Number(match[2]),
    projects: admitted().projects,
    donors: admitted().donors,
    ...(file === null ? {} : { newAdmitted: () => file.poll() }),
    ...(values['admitted-every-ms'] === undefined ? {} : { admittedEveryMs: Number(values['admitted-every-ms']) }),
    store: values.store,
    publicUrls,
    ...(invitations === null ? {} : { invitations }),
    invitedOnly,
    inContainer,
    ...(maxGb === undefined ? {} : { maxNodeBytes: Math.floor(maxGb * 1024 ** 3) }),
    ...(cert === undefined || certKey === undefined ? {} : { tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(certKey, 'utf8') } }),
    onStore: (opened) => logEvents(opened, live.log),
    onProblem: (text) => live.log.add(systemClock.nowMs(), text),
  });
  takeUpNow = takeUp;
  let closePage = async (): Promise<void> => undefined;
  onSignal(async () => {
    live.stop();
    await closePage();
    await stop();
  });
  process.stdout.write(`nectary node listening on ${url}\n`);
  if (page !== null && pageFile !== undefined) {
    // The node is worth more than its page: without one it goes on, and says why.
    try {
      const token = tokenIn(pageFile, systemRandom);
      const server = pageServer({ node, store, clock: systemClock, url: publicUrls.at(-1) ?? url, admitted, file: path ?? null, invitations, invitedOnly, inContainer, takeUp, say }, token);
      const at = await server.listen(Number(page[2]), page[1]!);
      closePage = () => server.close();
      writeAccess(pageFile, { url: at, token });
      process.stdout.write(`its page is on ${at}: nectary node page prints the address to open\n`);
    } catch (error) {
      say(`no page: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  live.show(({ height }) =>
    nodeLines({ url, overview: nodeOverview(node, store, admitted().donors), log: live.log, now_ms: systemClock.nowMs(), online_ms: DEFAULT_LEASE_MS }, height),
  );
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
