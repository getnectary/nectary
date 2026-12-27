// The page to run a node from, and the same for a terminal: what the jobs of all do, who is here and who asks to be, how
// each has behaved. What it can change is who may connect to the node, and nothing else:
// which donors a project uses and which projects a donor works for are said on their machines. So it invites
// projects only: a donor is invited by the project it is to work for, or a node that was broken into could
// give a project donors of its own.
//
// To a person, a project is a queen: whoever sends work.
//
// Metadata only, as the node's own screen. What donors say of themselves is text from others.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { duration, printable } from '../bridge/index.ts';
import { answerNodeCall, DEFAULT_LEASE_MS, FrontPage, httpsOrigin, invitationId, PageServer, Tickets, type Door, type DonorRecord, type InvitationChange, type KeyChange, type Node, type NodeCalls, type PageAnswer, type ProjectUsage, type Store, type TurnedAway, type Waiting, type WaitReason } from '../node/index.ts';
import type { Clock, Random } from '../ports.ts';
import { fingerprint, NectaryError, toBase64Url, type JobState, type KeyId } from '../protocol/index.ts';
import { calledIn, changeAdmitted, stateOf, type AdmittedFile, type FileInvitations, type GivenState } from './admitted.ts';
import { writeJson } from './common.ts';
import { pageHtml } from './pages.ts';
import { nodeOverview, type Lately, type NodeOverview } from './node-view.ts';
import { ago, short } from './screen.ts';

/** Open jobs the page lists, those that run first and then the oldest; the rest are counted. */
const MAX_JOBS_SHOWN = 200;
const FIRST: Partial<Record<JobState, number>> = { running: 0, leased: 1 };
const FIXED = 'the keys let in were given as flags, and stay: start the node with --admitted <file> to change them from here';

/** One thing a key did, and how often. `odd`: an honest one hardly ever does it. */
export interface Deed {
  text: string;
  count: number;
  odd: boolean;
}

/** `name` and `of` are what a key is called at this node: the name it was invited by, or its fingerprint. */
export interface NodeState {
  /** Where donors and bridges reach the node, with its key when it made its own certificate. Null until somebody says it. */
  url: string | null;
  /** Null when that address can be changed from here; else why not. */
  address_fixed: string | null;
  /** What a machine with nothing on it runs to join, up to its code. Missing when this node hands out no program. */
  install?: string;
  /** That key in short, as whoever connects with no code is shown it, to compare. */
  key_print?: string;
  now_ms: number;
  /** Since when deeds and refused sessions are counted. */
  since_ms: number;
  /** Null when keys can be changed from here; else why not. */
  fixed: string | null;
  strangers: { minute: number; hour: number; total: number };
  /** Inputs and results of all the projects; `max_bytes` null when the node was given no limit. */
  room: { bytes: number; max_bytes: number | null };
  waiting: Array<TurnedAway & { name: string }>;
  donors: Array<{ key: KeyId; name: string; seen_ms: number | null; online: boolean; offer: Offered | null; jobs: string[]; deeds: Deed[] }>;
  /** `seen_ms`: its last call, null for none since `since_ms`. One with nothing to ask is silent, and no worse for it. */
  projects: Array<{ key: KeyId; name: string; seen_ms: number | null; online: boolean; usage: ProjectUsage; deeds: Deed[] }>;
  /** The latest first. `of`: the project whose donor it lets in; missing for one that lets a project in. `name`: whom it is for. */
  invitations: Array<{ id: string; of?: string; name?: string; state: GivenState; given_ms: number; until_ms: number; used_by?: KeyId; used_ms?: number }>;
  /** Keys that come with no invitation are refused, and not shown as waiting. */
  invited_only: boolean;
  jobs: { open: number; shown: ShownJob[]; settled: Partial<Record<JobState, number>>; /** The last that ended, the latest first. */ lately: ShownJob[] };
}

type ShownJob = NodeOverview['open'][number] & {
  of: string;
  /** Who has it, or had it last; missing while it waits. */
  worker?: string;
  /** How long since the work printed something, for one that runs. */
  quiet_ms?: number;
  /** Why it waits, or why it failed. */
  why?: string;
  /** What `why` is made from, for one that waits: the page says it in the language of who reads. */
  waits?: Waits;
  /** What was sent and what came back, sealed as they are. */
  sent_bytes: number;
  back_bytes: number;
};
interface Waits {
  /** Who had it and went silent, and for how much longer it is kept for that one. */
  kept_for?: { name: string; left: string };
  /** Whether some worker could run it as things stand. */
  runnable: boolean;
  /** Each reason with the workers it is so of. None: no worker of its queen has come yet. */
  each: Array<{ reason: WaitReason; names: string[] }>;
}
type Offered = Pick<DonorRecord['offer'], 'free_slots' | 'kinds' | 'sandboxes' | 'adapters' | 'models' | 'paused' | 'resources' | 'image_notes'> & { projects: string[] };

const DEEDS: Record<string, { text: string; odd?: true }> = {
  rate_limited: { text: 'calls over the limit', odd: true },
  too_large: { text: 'bodies too large', odd: true },
  quota_exceeded: { text: 'calls over the quota', odd: true },
  hash_mismatch: { text: 'files that are not what they are named', odd: true },
  bad_request: { text: 'calls that make no sense', odd: true },
  bad_signature: { text: 'messages with a wrong signature', odd: true },
  forbidden: { text: 'calls for what is not its own', odd: true },
  // Nobody has shown the key yet at that point: said so that its holder is not blamed for it.
  session_signature: { text: 'sessions refused for a wrong signature (anyone can ask in its name)', odd: true },
  lease_ran_out: { text: 'jobs dropped in silence' },
  overran: { text: 'jobs past their time' },
  'failed secret_in_output': { text: 'jobs failed (secret in output)', odd: true },
};

function deedsOf(node: Node, key: KeyId): Deed[] {
  return Object.entries(node.conduct.of(key)).map(([what, count]) => {
    const known = DEEDS[what];
    const [status, reason] = what.split(' ');
    return { count, text: known?.text ?? `jobs ${status === 'timeout' ? 'timed out' : status}${reason === undefined ? '' : ` (${reason.replaceAll('_', ' ')})`}`, odd: known?.odd === true };
  });
}

/** What keeps a job from a worker, before the names of those it is so of. The page has the same words, as `wait_`. */
const WAITS: Record<WaitReason, string> = {
  busy: 'busy',
  offline: 'offline',
  ready: 'about to take it',
  adapter_paused: 'its agent paused for now',
  refused_before: 'refused it already',
  denied_by_job: 'not one it may go to',
  project_not_accepted: 'does not work for its queen',
  kind_not_offered: 'does not run this kind of job',
  no_such_adapter: 'has not the agent it asks for',
  sandbox_not_offered: 'has not the sandbox it needs',
  no_such_image: 'has not the image it needs',
  setup_not_allowed: 'has not said yes to its setup',
  docker_not_given: 'gives it no Docker of its own',
  not_enough_resources: 'has not the hardware it needs',
  over_limits: 'gives a job less time or room than it asks for',
  host_not_allowed: 'does not let it reach the hosts it needs',
};

function waitsOf({ donors, runnable_by, kept_for }: Waiting, now: number, nameOf: (key: KeyId) => string): Waits {
  const by = new Map<WaitReason, string[]>();
  for (const { donor, reason } of donors) by.set(reason, [...(by.get(reason) ?? []), nameOf(donor)]);
  return {
    ...(kept_for === undefined ? {} : { kept_for: { name: nameOf(kept_for.donor), left: duration(Math.max(0, kept_for.until_ms - now)) } }),
    runnable: runnable_by > 0,
    each: [...by].map(([reason, names]) => ({ reason, names })),
  };
}

function whyWaiting({ kept_for, runnable, each }: Waits): string {
  if (kept_for !== undefined) return `Kept for ${kept_for.name}, which had it and went silent, for another ${kept_for.left}`;
  if (each.length === 0) return 'No worker of its queen has come yet';
  const reasons = upper(each.map(({ reason, names }) => `${WAITS[reason]}: ${names.join(', ')}`).join(' · '));
  return runnable ? reasons : `No worker can run it as things stand. ${reasons}`;
}

const upper = (text: string): string => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

function shownJob(node: Node, job: NodeOverview['open'][number], now: number, nameOf: (key: KeyId) => string): ShownJob {
  const { waiting, worker } = node.jobs.status(job.project, job.job_id);
  const { donor, sent_bytes, back_bytes, reason } = node.jobs.outline(job.project, job.job_id);
  const waits = waiting === undefined ? undefined : waitsOf(waiting, now, nameOf);
  const why = waits !== undefined ? whyWaiting(waits) : job.state === 'failed' ? reason?.replaceAll('_', ' ') : undefined;
  return {
    ...job,
    of: nameOf(job.project),
    ...(donor === undefined || waiting !== undefined ? {} : { worker: nameOf(donor) }),
    ...(job.state !== 'running' || worker?.quiet_ms === undefined ? {} : { quiet_ms: worker.quiet_ms }),
    ...(why === undefined ? {} : { why }),
    ...(waits === undefined ? {} : { waits }),
    sent_bytes,
    back_bytes,
  };
}

function offered(offer: DonorRecord['offer'], nameOf: (key: KeyId) => string): Offered {
  const { free_slots, kinds, sandboxes, adapters, models, paused, resources, image_notes, projects } = offer;
  return { free_slots, kinds, sandboxes, adapters, models, paused, resources, image_notes, projects: projects.map(nameOf) };
}

/** Where other machines reach the node. */
export interface NodeAddress {
  /** With the key of the node when it made its own certificate; null while it is not known. */
  now: () => string | null;
  /** Null when the page may change it; else why not. */
  fixed: string | null;
  /** False when it was that one already. */
  tell: (origin: string) => boolean;
  /** The line of the installer, for that address. */
  install?: () => string | undefined;
}

export interface PageParts {
  node: Node;
  store: Store;
  clock: Clock;
  lately: Lately;
  address: NodeAddress;
  admitted: () => AdmittedFile;
  /** The file of the keys let in; without one they were given by flags, and stay. */
  file: string | null;
  /** Those of that file; null without one. */
  invitations: FileInvitations | null;
  invitedOnly: boolean;
  inContainer?: boolean;
  /** Has the node take up the file at once. */
  takeUp: () => void;
  /** Told of each change, for the node's log. */
  say: (line: string) => void;
}

export function nodeState({ node, store, clock, address, lately, admitted, file, invitedOnly }: PageParts): NodeState {
  const keys = admitted();
  const { projects, donors, invitations } = keys;
  const nameOf = (key: KeyId): string => calledIn(keys, key);
  const now = clock.nowMs();
  const overview = nodeOverview(node, store, donors);
  const open = [...overview.open].sort((a, b) => (FIRST[a.state] ?? 2) - (FIRST[b.state] ?? 2) || a.since_ms - b.since_ms);
  const url = address.now();
  const install = address.install?.();
  const shown = (job: NodeOverview['open'][number]): ShownJob => shownJob(node, job, now, nameOf);
  const online = (seen: number | null): boolean => seen !== null && now - seen <= DEFAULT_LEASE_MS;
  return {
    url,
    address_fixed: address.fixed,
    ...(install === undefined ? {} : { install }),
    ...(url?.includes('#') === true ? { key_print: fingerprint(`ed25519:${url.slice(url.indexOf('#') + 1)}` as KeyId) } : {}),
    now_ms: now,
    since_ms: node.conduct.since_ms,
    fixed: file === null ? FIXED : null,
    strangers: node.conduct.strangers(),
    room: node.jobs.room(),
    waiting: node.conduct.waiting().map((one) => ({ ...one, name: nameOf(one.key) })),
    donors: overview.donors.map(({ donor, seen_ms, offer, jobs }) => ({
      key: donor,
      name: nameOf(donor),
      seen_ms,
      online: online(seen_ms),
      offer: offer === null ? null : offered(offer, nameOf),
      jobs,
      deeds: deedsOf(node, donor),
    })),
    projects: projects.map((key) => {
      const seen_ms = node.conduct.heardAt(key, 'project');
      return { key, name: nameOf(key), seen_ms, online: online(seen_ms), usage: node.jobs.usage(key), deeds: deedsOf(node, key) };
    }),
    invitations: invitations
      .map((one) => ({
        id: one.id,
        ...(one.project === undefined ? {} : { of: nameOf(one.project) }),
        ...(one.name === undefined ? {} : { name: one.name }),
        state: stateOf(one, now),
        given_ms: one.given_ms,
        until_ms: one.until_ms,
        ...(one.used === undefined ? {} : { used_by: one.used.key, used_ms: one.used.at_ms }),
      }))
      .reverse(),
    invited_only: invitedOnly,
    jobs: { open: overview.open.length, shown: open.slice(0, MAX_JOBS_SHOWN).map(shown), settled: overview.settled, lately: lately.jobs().map(shown) },
  };
}

function changeKey({ file, admitted, takeUp, say }: PageParts, { action, role, key, name }: KeyChange): boolean {
  if (file === null) throw new NectaryError('forbidden', FIXED);
  let changed: boolean;
  try {
    changed = changeAdmitted(file, role, key, action === 'let_in', name);
  } catch (error) {
    throw new NectaryError('unavailable', error instanceof Error ? error.message : String(error));
  }
  // Even when the file said so already: the node may not have looked at it since.
  takeUp();
  if (changed) say(`${action === 'let_in' ? 'let in' : 'blocked'} from the page: ${WORD[role]} ${calledIn(admitted(), key)} ${key}`);
  return changed;
}

const nodeCalls = (parts: PageParts): NodeCalls => ({
  state: () => nodeState(parts),
  change: (change) => changeKey(parts, change),
  invite: (change) => {
    if (parts.invitations === null) throw new NectaryError('forbidden', FIXED);
    // The code carries the address: with none, whoever gets it goes nowhere.
    if (change.action === 'give' && parts.address.now() === null) throw new NectaryError('state_conflict', 'say first at which address other machines reach this node');
    return parts.invitations.change(change);
  },
  address: (url) => {
    if (parts.address.fixed !== null) throw new NectaryError('forbidden', parts.address.fixed);
    return parts.address.tell(httpsOrigin(url));
  },
});

const HTML = (): string => pageHtml('node-page.html');

/**
 * The page on this machine alone, by which the commands speak to the node too. The pages of others lead here and this one
 * leads to none.
 */
export const pageServer = (parts: PageParts, token: string, tickets: Tickets, door: Door | null = null): PageServer =>
  new PageServer({ ...nodeCalls(parts), html: HTML(), token, tickets, door, inContainer: parts.inContainer ?? false });

/** The same page at the node's own port, behind a password. */
export function frontPage(parts: PageParts, door: Door, name: string, files: (path: string) => PageAnswer | undefined): FrontPage {
  const calls = nodeCalls(parts);
  return new FrontPage({
    call: (call, body) => answerNodeCall(calls, call, body),
    // The first visit says where it was opened, whatever the node was started with: one whose address is fixed has no use for it.
    address: (url) => void (parts.address.fixed === null && calls.address(url)),
    html: HTML(),
    door,
    name,
    files,
  });
}

// ---- the file that says where the page is, and the token for it ----------------------------------

/** In the folder of the node, unless it is started with another. */
export const PAGE_FILE = 'page.json';

export interface PageAccess {
  url: string;
  token: string;
  /** Where the node said it is reached, with its key if it made its own certificate. */
  node?: string;
  /** The page open to the network, when there is one: where it is from this machine, or from any once the node has an address. */
  front?: string;
}

export function readAccess(file: string): PageAccess | null {
  if (!existsSync(file)) return null;
  if ((statSync(file).mode & 0o077) !== 0) throw new Error(`${file}: others can read this token, and whoever has it runs the node: chmod 600 ${file}`);
  const { url, token, node, front } = JSON.parse(readFileSync(file, 'utf8')) as Partial<PageAccess>;
  if (typeof url !== 'string' || typeof token !== 'string' || token.length < 32) throw new Error(`${file}: not what a node writes there: delete it and start the node again`);
  return { url, token, ...(typeof node === 'string' ? { node } : {}), ...(typeof front === 'string' ? { front } : {}) };
}

/** The token of before, or a new one: an address kept by its owner stays good when the node starts again. */
export function tokenIn(file: string, random: Random): string {
  return readAccess(file)?.token ?? toBase64Url(random.bytes(32));
}

/** Of the node of this home, if one ran here with a page. */
export function accessOf(home: string): PageAccess | null {
  const settings = join(home, 'node', 'node.json');
  const named = existsSync(settings) ? (JSON.parse(readFileSync(settings, 'utf8')) as Record<string, unknown>)['page-file'] : undefined;
  return readAccess(typeof named === 'string' ? named : join(home, 'node', PAGE_FILE));
}

export function writeAccess(file: string, access: PageAccess): void {
  writeJson(file, { ...access });
}

// ---- for a terminal ------------------------------------------------------------------------------

/** One call to the page of a node that runs. Throws, with the reason, when it is not answered. */
export async function callPage({ url, token }: PageAccess, path = '/state', change?: KeyChange | InvitationChange | Record<string, never>): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url + path, {
      method: change === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}` },
      ...(change === undefined ? {} : { body: JSON.stringify(change) }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error(`nothing answers at ${url}: does the node run?`);
  }
  const body = (await response.json()) as { error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message ?? `the node answered ${response.status}`);
  return body;
}

/** Has a node that runs let a project in, and gives the token for it: made here, so that the node knows its hash only. */
export async function askInvitation(access: PageAccess, random: Random, forMs: number, name?: string): Promise<{ id: string; token: string }> {
  const token = toBase64Url(random.bytes(32));
  const id = invitationId(token);
  await callPage(access, '/invitations', { action: 'give', id, for_ms: forMs, ...(name === undefined ? {} : { name }) });
  return { id, token };
}

/** What a role is called to a person. */
export const WORD = { project: 'queen', donor: 'worker' } as const;

export function stateLines(state: NodeState): string[] {
  const since = (ms: number): string => `${ago(state.now_ms - ms)} ago`;
  const deeds = (list: Deed[]): string[] => list.map(({ text, count, odd }) => `    ${odd ? '! ' : ''}${text}: ${count}`);
  const named = (key: KeyId, name: string): string => (name === fingerprint(key) ? key : `${name}  ${key}`);
  const lines = [
    `nectary node ${state.url ?? 'with no address for other machines yet: its page asks for it'}`,
    ...(state.key_print === undefined ? [] : [`its key, for whoever connects to compare: ${state.key_print}`]),
    `sessions refused: ${state.strangers.minute} in the last minute, ${state.strangers.hour} in the last hour, ${state.strangers.total} since ${since(state.since_ms)}`,
    `files kept: ${megabytes(state.room.bytes)}${state.room.max_bytes === null ? '' : ` of ${megabytes(state.room.max_bytes)}`}`,
    ...(state.fixed === null ? [] : [state.fixed]),
    '',
    'Waiting to be let in',
    ...(state.waiting.length > 0 ? [] : [state.invited_only ? '  nobody: a key that comes with no invitation is refused' : '  nobody']),
    ...state.waiting.map(
      (one) => `  ${WORD[one.role]} ${one.called === undefined ? '' : `${one.called}, `}${fingerprint(one.key)}${one.for === undefined ? '' : `, to work for ${one.for}`}  ${named(one.key, one.name)}  asked ${one.times} times, last ${since(one.last_ms)}${one.taken_out_ms === undefined ? '' : `; blocked ${since(one.taken_out_ms)}`}`,
    ),
    '',
    'Workers',
    ...(state.donors.length === 0 ? ['  none let in'] : []),
    ...state.donors.flatMap(({ key, name, seen_ms, online, offer, jobs, deeds: did }) => [
      `  ${named(key, name)}  ${seen_ms === null ? 'never seen' : online ? 'online' : `offline, last seen ${since(seen_ms)}`}`,
      ...(offer === null ? [] : [`    ${offer.free_slots} free slot(s); runs ${[...offer.kinds, ...offer.adapters].join(', ') || 'nothing'}; ${jobs.length === 0 ? 'no job' : `on ${jobs.map(short).join(', ')}`}`]),
      ...deeds(did),
    ]),
    '',
    'Queens',
    ...(state.projects.length === 0 ? ['  none yet: nectary invite queen'] : []),
    ...state.projects.flatMap(({ key, name, usage, deeds: did }) => [
      `  ${named(key, name)}  ${usage.open_jobs} of ${usage.max_open_jobs} open jobs, ${megabytes(usage.bytes)} of ${megabytes(usage.max_bytes)}`,
      ...deeds(did),
    ]),
    '',
    'Invitations',
    ...(state.invitations.length === 0 ? ['  none given'] : []),
    ...state.invitations.map(
      (one) =>
        `  ${one.id.slice(0, 8)}  ${one.of === undefined ? 'a queen' : `a worker of ${one.of}`}${one.name === undefined ? '' : `, ${one.name}`}  ${one.state === 'open' ? `open for ${ago(one.until_ms - state.now_ms)} more` : one.used_ms === undefined ? one.state : `used ${since(one.used_ms)} by ${one.used_by}`}`,
    ),
    '',
    'Jobs',
    ...(state.jobs.open === 0 ? ['  none waiting or running'] : []),
    ...state.jobs.shown.map((job) => `  ${short(job.job_id)}  ${job.of}  ${job.summary}`),
    ...(state.jobs.open > state.jobs.shown.length ? [`  … ${state.jobs.open - state.jobs.shown.length} more`] : []),
    `  ended: ${Object.entries(state.jobs.settled).map(([name, count]) => `${count} ${name}`).join(', ') || 'none'}`,
  ];
  // What donors wrote could otherwise move the cursor.
  return lines.map((line) => printable(line));
}

function megabytes(bytes: number): string {
  return `${Math.ceil(bytes / 1024 ** 2)} MB`;
}
