// `node src/cli/node.ts --listen 127.0.0.1:7070 --project <key id> --donor <key id> [--store nectary-node.db] [--plain]
//   [--tls-cert cert.pem --tls-key key.pem] [--public-url https://node.example]`
// `--admitted keys.json` in place of --project and --donor: {"projects": [...], "donors": [...]}, read
// again while the node runs, so a key is let in or taken out with no restart. Taken out: its sessions
// end, a project's queued jobs wait, a donor's jobs go to another.
// `--public-url`: how donors and bridges reach it, when that is not the address it listens on (a name, a
// proxy in front). Repeat it for more than one. A client signs in to the URL it was given and no other.
// Plain HTTP is for this machine only, or for a proxy on it that speaks TLS to the rest. Off loopback the node
// speaks TLS itself, with a certificate it makes from a key of its own (--own-key), and its address carries that
// key, `https://192.168.1.5:7443#<key>`: whoever has the address checks the key, and needs no file.
// `--own-certificate` has it do so on loopback too. `--tls-cert` and `--tls-key`
// give it one that others vouch for: clients check that as any https client does.
// `--in-container`: the network it listens on is a container's: which port is published, and what is in front of it, is
// said outside, so plain HTTP on 0.0.0.0 is no fault with --behind-proxy. docs/node-image.md
// `--page 127.0.0.1:7080 --page-file page.json`: a page to run the node from, for this machine only. The file
// keeps its token and where it listens. A node that is reached by https has the same page at its own address too,
// behind a password that the first visit sets with a code printed here.
// `--behind-proxy`: plain HTTP even in a container, for something in front that speaks TLS.
// Starts a node: the real clock and random source, a SQLite store (`:memory:` keeps nothing), the
// HTTP server. A node started again over the same file carries on with the jobs it had. Prints the URL,
// then shows donors and jobs: live on a terminal, a line per event elsewhere or with --plain.

import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Admitted, bothCertificates, curlPins, DEFAULT_LEASE_MS, Door, type FrontPage, isLoopback, Node, NodeServer, type NodeTls, ownCertificate, SqliteStore, type Invitations, type Store } from '../node/index.ts';
import { WatchedFile } from '../donor/index.ts';
import { fingerprint, isKeyId, sha256Hex, utf8, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { calledIn, FileInvitations, parseAdmitted, type AdmittedFile } from './admitted.ts';
import { fail, flags, isMain, loadSeed, onCrash, onSignal, type Options } from './common.ts';
import { browserOf, DOOR_FILE, DoorFile } from './door-file.ts';
import { handedIn } from './handed.ts';
import { installFiles, installLine, installScript, programHere } from './install.ts';
import { frontPage, pageServer, tokenIn, writeAccess, type NodeAddress, type PageParts } from './node-page.ts';
import { Lately, logEvents, nodeLines, nodeOverview } from './node-view.ts';
import { placesOf } from './places.ts';
import { openLive } from './screen.ts';
import { ticketsHere } from './service.ts';

export interface NodeCommand {
  host: string;
  port: number;
  projects: KeyId[];
  donors: KeyId[];
  names?: Record<KeyId, string>;
  /** Asked on a period for the keys the operator changed it to, or null. */
  newAdmitted?: () => Admitted | null;
  admittedEveryMs?: number;
  /** A SQLite file, made if missing, or `:memory:`. */
  store: string;
  tls?: NodeTls;
  publicUrls?: string[];
  invitations?: Invitations;
  invitedOnly?: boolean;
  inContainer?: boolean;
  /** Most bytes of inputs and results kept for all the projects together. */
  maxNodeBytes?: number;
  /** Called with the store before the node acts on it, to watch what it does. */
  onStore?: (store: Store) => void;
  onProblem?: (text: string) => void;
  /** The page at the node's own address, if it is to have one. */
  page?: (node: Node, store: Store) => FrontPage | undefined;
  /** How its certificates are told to curl, when its page hands out the program. */
  install?: { pins: string | null; keep?: (sha256: string, bytes: Uint8Array) => void };
}

const DEFAULT_ADMITTED_EVERY_MS = 5_000;

export interface StartedNode {
  url: string;
  node: Node;
  store: Store;
  /** Asks for new keys now, not at the next period. */
  takeUp: () => void;
  /** Takes those that come by that address, from now on. */
  answersAt: (url: string) => void;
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
  const front = options.page?.(node, store);
  const server = new NodeServer({
    node,
    clock: systemClock,
    random: systemRandom,
    admitted: { projects: options.projects, donors: options.donors, ...(options.names === undefined ? {} : { names: options.names }) },
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    ...(options.publicUrls === undefined ? {} : { publicUrls: options.publicUrls }),
    ...(options.invitations === undefined ? {} : { invitations: options.invitations }),
    ...(options.invitedOnly === undefined ? {} : { invitedOnly: options.invitedOnly }),
    ...(options.inContainer === undefined ? {} : { inContainer: options.inContainer }),
    ...(options.onProblem === undefined ? {} : { onProblem: options.onProblem }),
    ...(front === undefined ? {} : { page: front }),
    ...(options.install === undefined ? {} : { install: options.install }),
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
    answersAt: (at) => server.answersAt(at),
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
  'in-container': { type: 'boolean', default: false, help: 'it runs in a container: who reaches it is up to what publishes its ports' },
  'behind-proxy': { type: 'boolean', default: false, help: 'speak plain HTTP, on 127.0.0.1 or in a container, for something in front that speaks TLS; give its address with --public-url' },
  'max-gb': { type: 'string', value: '<n>', help: 'most that the inputs and results of all projects may take together (default no limit but the 10 GB of each)' },
  page: { type: 'string', value: '<host:port>', help: 'where the page to run the node from is on this machine, with --page-file; "off" for no page, here or at its https address' },
  'page-file': { type: 'string', value: '<file>', help: "where the page's address and token are kept, made if missing" },
  plain: { type: 'boolean', default: false, help: 'print a line per event instead of the live screen' },
  'public-url': { type: 'string', multiple: true, default: [], value: '<url>', help: 'URL donors and bridges reach the node at, if not the listen address, repeatable' },
  'own-certificate': { type: 'boolean', default: false, help: 'speak TLS on 127.0.0.1 too, with a certificate the node makes, known by the key in its address; off it, that is what it does with no --tls-cert' },
  'own-key': { type: 'string', default: 'nectary-node-tls.key', value: '<file>', help: "the key of the node's own certificate, made if missing (default nectary-node-tls.key)" },
  'tls-cert': { type: 'string', value: '<file>', help: 'TLS certificate that clients check as any other, with --tls-key' },
  'tls-key': { type: 'string', value: '<file>', help: 'private key of --tls-cert' },
} as const satisfies Options;

/** `home`: where the other pages of this machine are, when it is started as `nectary node`. */
export async function main(argv: string[], home?: string): Promise<void> {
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
  if (cert !== undefined && values['own-certificate']) fail('--own-certificate and --tls-cert: one or the other (one given before is in the node.json of its folder)');
  const behindProxy = values['behind-proxy'];
  if (behindProxy && (cert !== undefined || values['own-certificate'])) fail('--behind-proxy is for a node that speaks no TLS itself: take out --own-certificate or --tls-cert (one given before is in the node.json of its folder)');
  if (behindProxy && !isLoopback(match[1]!) && !inContainer) fail(`--behind-proxy: plain HTTP on ${match[1]} would show every token and file to the network: listen on 127.0.0.1`);
  const seed = cert === undefined && !behindProxy && (values['own-certificate'] || !isLoopback(match[1]!)) ? loadSeed(values['own-key'], systemRandom) : null;
  const own = seed === null ? null : ownCertificate(seed);
  const page = values.page === undefined || values.page === 'off' ? null : /^(.+):(\d+)$/.exec(values.page);
  if (page === null && values.page !== undefined && values.page !== 'off') fail('--page takes host:port, or off');
  if (page !== null && !isLoopback(page[1]!) && !inContainer) fail(`--page ${values.page}: it is for this machine only; from another one, reach it through SSH`);
  const pageFile = values['page-file'];
  if (page !== null && pageFile === undefined) fail('--page needs --page-file');
  const publicUrls = values['public-url'];
  const notUrl = publicUrls.find((url) => !/^https?:\/\/[^/]/.test(url) || !URL.canParse(url));
  if (notUrl !== undefined) fail(`--public-url: not an http(s) URL: ${notUrl}`);
  const inClear = own === null ? undefined : publicUrls.find((url) => !url.startsWith('https:'));
  if (inClear !== undefined) fail(`--public-url ${inClear}: this node speaks TLS, so its address is https`);
  if (behindProxy && !publicUrls.some((url) => url.startsWith('https:'))) fail('--behind-proxy: give --public-url, the https address of what is in front');
  // For a browser that is reached by https alone: a password never goes in clear, nor a cookie.
  const fronted = page !== null && (own !== null || cert !== undefined || publicUrls.some((url) => url.startsWith('https:')));
  const everywhere = /^(0\.0\.0\.0|\[?::\]?)$/.test(match[1]!);
  if (everywhere && publicUrls.length === 0 && !fronted) {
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
  const admitted = (): AdmittedFile => file?.current ?? { projects: values.project, donors: values.donor, invitations: [], names: {} };
  const nameOf = (key: KeyId): string => calledIn(admitted(), key);
  const say = (line: string): void => live.log.add(systemClock.nowMs(), line);
  // The node is started with them, and they have it take up what they change.
  let takeUpNow = (): void => undefined;
  const invitations = path === undefined ? null : new FileInvitations({ file: path, clock: systemClock, now: admitted, takeUp: () => takeUpNow(), say });
  const invitedOnly = values['invited-only'];
  const carrying = (bare: string): string => (own === null ? bare : `${bare.replace(/\/+$/, '')}#${own.pin}`);
  const doorFile = fronted ? doorIn(join(dirname(pageFile!), DOOR_FILE)) : null;
  const handed = handedIn(join(dirname(pageFile ?? '.'), 'handed'));
  const browser = own === null || !fronted ? null : browserOf(seed!, join(dirname(values['own-key']), 'browser.pem'));
  const pins = own === null || browser === null ? null : curlPins(browser.cert, own.cert);
  /** Where it listens, once it does. */
  let here: string | null = null;
  /** Told once it listens. */
  let toldAddress = (_origin: string): void => undefined;
  const address: NodeAddress = {
    now: () => {
      const bare = publicUrls.at(-1) ?? doorFile?.addresses.at(-1) ?? (everywhere ? null : here);
      return bare === null ? null : carrying(bare);
    },
    fixed: publicUrls.length > 0 ? 'its address was given with --public-url, and stays: start the node with another to change it' : doorFile === null ? 'its address is the one it listens on: start the node with --public-url to say another' : null,
    tell: (origin) => {
      if (doorFile === null || !doorFile.tell(origin)) return false;
      toldAddress(origin);
      return true;
    },
    ...(fronted ? { install: () => ((at) => (at === null ? undefined : (installLine(at, pins, installScript(at, pins, programHere()).sha256) ?? undefined)))(address.now()) } : {}),
  };
  const door = doorFile === null ? null : new Door({ clock: systemClock, random: systemRandom, kept: () => doorFile.password, keep: (password) => doorFile.keep(password), say });
  let parts!: PageParts;
  const { url, node, store, takeUp, answersAt, stop } = await startNode({
    host: match[1]!,
    port: Number(match[2]),
    projects: admitted().projects,
    donors: admitted().donors,
    names: admitted().names,
    ...(file === null ? {} : { newAdmitted: () => file.poll() }),
    ...(values['admitted-every-ms'] === undefined ? {} : { admittedEveryMs: Number(values['admitted-every-ms']) }),
    store: values.store,
    publicUrls: [...publicUrls, ...(doorFile?.addresses ?? [])],
    ...(invitations === null ? {} : { invitations }),
    invitedOnly,
    inContainer,
    ...(fronted ? { install: { pins, keep: handed.keep } } : {}),
    ...(maxGb === undefined ? {} : { maxNodeBytes: Math.floor(maxGb * 1024 ** 3) }),
    ...(own !== null ? { tls: browser === null ? own : bothCertificates(own, browser) } : cert === undefined || certKey === undefined ? {} : { tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(certKey, 'utf8') } }),
    onStore: (opened) => logEvents(opened, live.log, nameOf),
    onProblem: (text) => live.log.add(systemClock.nowMs(), text),
    page: (opened, kept) => {
      parts = { node: opened, store: kept, lately: new Lately(opened, kept), clock: systemClock, address, admitted, file: path ?? null, invitations, invitedOnly, inContainer, takeUp: () => takeUpNow(), say };
      // The cookie is told from that of another node at the same host by the key, or by the folder it is kept in.
      return door === null ? undefined : frontPage(parts, door, sha256Hex(utf8(own?.pin ?? pageFile!)).slice(0, 8), installFiles(address.now, pins, handed.get));
    },
  });
  takeUpNow = takeUp;
  here = url;
  /** Has the commands of this machine find the node where it is now. */
  let note = (): void => undefined;
  toldAddress = (origin) => {
    answersAt(origin);
    note();
    say(`other machines reach it at ${origin}, as its page was told`);
  };
  let closePage = async (): Promise<void> => undefined;
  onSignal(async () => {
    live.stop();
    await closePage();
    await stop();
  });
  process.stdout.write(`nectary node listening on ${carrying(url)}\n`);
  if (own !== null) process.stdout.write(`its key, for whoever connects to compare: ${fingerprint(`ed25519:${own.pin}` as KeyId)}\n`);
  if (browser !== null) process.stdout.write(`its certificate as a browser shows it, SHA-256: ${new X509Certificate(browser.cert).fingerprint256}\n`);
  /** Where a browser finds the page that is open to the network: before anybody says its address, on this machine. */
  const front = (): string => (address.now() ?? `https://127.0.0.1:${new URL(url).port}`).replace(/#.*$/, '');
  const doorWords = (): string[] => {
    const code = door?.code ?? null;
    if (code === null) return [];
    return [
      `its page: ${address.now() === null ? `https://<the address of this machine>:${new URL(url).port}, or ${front()} on this machine` : front()}`,
      `  the first visit asks for this code, and sets the password: ${code}`,
      ...(own === null ? [] : ['  the browser warns once, since nobody but this node vouches for its certificate: go on']),
    ];
  };
  if (door !== null) process.stdout.write(door.isSet ? `its page is on ${front()}\n` : `\n${doorWords().join('\n')}\n\n`);
  if (page !== null && pageFile !== undefined) {
    // The node is worth more than its page: without one it goes on, and says why.
    try {
      const token = tokenIn(pageFile, systemRandom);
      const server = pageServer(parts, token, ticketsHere(), door, home === undefined ? undefined : placesOf({ home, here: 'node' }));
      const at = await server.listen(Number(page[2]), page[1]!);
      closePage = () => server.close();
      note = () => {
        const now = address.now();
        writeAccess(pageFile, { url: at, token, ...(now === null ? {} : { node: now }), ...(door === null ? {} : { front: front() }) });
      };
      note();
      if (door === null) process.stdout.write(`its page is on ${at}: nectary node page prints the address to open\n`);
    } catch (error) {
      say(`${door === null ? 'no page' : 'nectary node show and the like do not reach it'}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (page !== null && admitted().projects.length === 0) process.stdout.write('nobody sends work through it yet: nectary invite queen prints the line for a machine that does\n');
  live.show(({ height }) =>
    nodeLines({ url: address.now() ?? carrying(url), door: doorWords(), overview: nodeOverview(node, store, admitted().donors), log: live.log, now_ms: systemClock.nowMs(), online_ms: DEFAULT_LEASE_MS, nameOf }, height),
  );
}

function doorIn(path: string): DoorFile {
  try {
    return new DoorFile(path);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
