// The page to run a node from, and the same for a terminal: who is let in, who asks to be, how each has
// behaved, and what the jobs do. What it can change is who may connect to the node, and nothing else:
// which donors a project uses and which projects a donor works for are said on their machines.
//
// Metadata only, as the node's own screen. What donors say of themselves is text from others.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { printable } from '../bridge/index.ts';
import { DEFAULT_LEASE_MS, invitationId, isLoopback, PageServer, type DonorRecord, type InvitationChange, type KeyChange, type Node, type ProjectUsage, type Store, type TurnedAway } from '../node/index.ts';
import type { Clock, Random } from '../ports.ts';
import { fingerprint, NectaryError, toBase64Url, type JobState, type KeyId } from '../protocol/index.ts';
import { changeAdmitted, stateOf, type AdmittedFile, type FileInvitations, type GivenState } from './admitted.ts';
import { writeJson } from './common.ts';
import { writeCode } from './invitation.ts';
import { nodeOverview, type NodeOverview } from './node-view.ts';
import { ago, short } from './screen.ts';

/** Open jobs the page lists, the oldest; the rest are counted. */
const MAX_JOBS_SHOWN = 200;
const FIXED = 'the keys let in were given as flags, and stay: start the node with --admitted <file> to change them from here';

/** One thing a key did, and how often. `odd`: an honest one hardly ever does it. */
export interface Deed {
  text: string;
  count: number;
  odd: boolean;
}

export interface NodeState {
  /** Where donors and bridges reach the node. */
  url: string;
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
  projects: Array<{ key: KeyId; name: string; usage: ProjectUsage; invitation: string; deeds: Deed[] }>;
  /** Those given for one machine, the latest first. `of`: the project's name. */
  invitations: Array<{ id: string; of: string; state: GivenState; given_ms: number; until_ms: number; used_by?: KeyId; used_ms?: number }>;
  /** Keys that come with no invitation are refused, and not shown as waiting. */
  invited_only: boolean;
  /** `of`: the project's name. */
  jobs: { open: number; shown: Array<NodeOverview['open'][number] & { of: string }>; settled: Partial<Record<JobState, number>> };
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

function offered(offer: DonorRecord['offer']): Offered {
  const { free_slots, kinds, sandboxes, adapters, models, paused, resources, image_notes, projects } = offer;
  return { free_slots, kinds, sandboxes, adapters, models, paused, resources, image_notes, projects: projects.map((key) => fingerprint(key)) };
}

export interface PageParts {
  node: Node;
  store: Store;
  clock: Clock;
  /** Where donors and bridges reach the node. */
  url: string;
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

export function nodeState({ node, store, clock, url, admitted, file, invitedOnly }: PageParts): NodeState {
  const { projects, donors, invitations } = admitted();
  const now = clock.nowMs();
  const overview = nodeOverview(node, store, donors);
  return {
    url,
    now_ms: now,
    since_ms: node.conduct.since_ms,
    fixed: file === null ? FIXED : null,
    strangers: node.conduct.strangers(),
    room: node.jobs.room(),
    waiting: node.conduct.waiting().map((one) => ({ ...one, name: fingerprint(one.key) })),
    donors: overview.donors.map(({ donor, seen_ms, offer, jobs }) => ({
      key: donor,
      name: fingerprint(donor),
      seen_ms,
      online: seen_ms !== null && now - seen_ms <= DEFAULT_LEASE_MS,
      offer: offer === null ? null : offered(offer),
      jobs,
      deeds: deedsOf(node, donor),
    })),
    projects: projects.map((key) => ({
      key,
      name: fingerprint(key),
      usage: node.jobs.usage(key),
      invitation: `nectary join ${writeCode({ node: url, project: key })}`,
      deeds: deedsOf(node, key),
    })),
    invitations: invitations
      .map((one) => ({
        id: one.id,
        of: fingerprint(one.project),
        state: stateOf(one, now),
        given_ms: one.given_ms,
        until_ms: one.until_ms,
        ...(one.used === undefined ? {} : { used_by: one.used.donor, used_ms: one.used.at_ms }),
      }))
      .reverse(),
    invited_only: invitedOnly,
    jobs: { open: overview.open.length, shown: overview.open.slice(0, MAX_JOBS_SHOWN).map((job) => ({ ...job, of: fingerprint(job.project) })), settled: overview.settled },
  };
}

function changeKey({ file, takeUp, say }: PageParts, { action, role, key }: KeyChange): boolean {
  if (file === null) throw new NectaryError('forbidden', FIXED);
  let changed: boolean;
  try {
    changed = changeAdmitted(file, role, key, action === 'let_in');
  } catch (error) {
    throw new NectaryError('unavailable', error instanceof Error ? error.message : String(error));
  }
  // Even when the file said so already: the node may not have looked at it since.
  takeUp();
  if (changed) say(`${action === 'let_in' ? 'let in' : 'blocked'} from the page: ${role} ${fingerprint(key)} ${key}`);
  return changed;
}

export const pageServer = (parts: PageParts, token: string): PageServer =>
  new PageServer({
    html: readFileSync(new URL('./node-page.html', import.meta.url), 'utf8'),
    token,
    state: () => nodeState(parts),
    change: (change) => changeKey(parts, change),
    invite: (change) => {
      if (parts.invitations === null) throw new NectaryError('forbidden', FIXED);
      return parts.invitations.change(change);
    },
    inContainer: parts.inContainer ?? false,
  });

// ---- the file that says where the page is, and the token for it ----------------------------------

/** In the folder of the node, unless it is started with another. */
export const PAGE_FILE = 'page.json';

export interface PageAccess {
  url: string;
  token: string;
}

export function readAccess(file: string): PageAccess | null {
  if (!existsSync(file)) return null;
  if ((statSync(file).mode & 0o077) !== 0) throw new Error(`${file}: others can read this token, and whoever has it runs the node: chmod 600 ${file}`);
  const { url, token } = JSON.parse(readFileSync(file, 'utf8')) as Partial<PageAccess>;
  if (typeof url !== 'string' || typeof token !== 'string' || token.length < 32) throw new Error(`${file}: not what a node writes there: delete it and start the node again`);
  return { url, token };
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
export async function callPage({ url, token }: PageAccess, path = '/state', change?: KeyChange | InvitationChange): Promise<unknown> {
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

/** Asks a node that runs for an invitation, and gives its token: made here, so that the node knows its hash only. */
export async function askInvitation(access: PageAccess, random: Random, project: KeyId, forMs: number): Promise<{ id: string; token: string }> {
  const token = toBase64Url(random.bytes(32));
  const id = invitationId(token);
  await callPage(access, '/invitations', { action: 'give', id, project, for_ms: forMs });
  return { id, token };
}

export function stateLines(state: NodeState): string[] {
  const since = (ms: number): string => `${ago(state.now_ms - ms)} ago`;
  const deeds = (list: Deed[]): string[] => list.map(({ text, count, odd }) => `    ${odd ? '! ' : ''}${text}: ${count}`);
  const lines = [
    `nectary node ${state.url}`,
    `sessions refused: ${state.strangers.minute} in the last minute, ${state.strangers.hour} in the last hour, ${state.strangers.total} since ${since(state.since_ms)}`,
    `files kept: ${megabytes(state.room.bytes)}${state.room.max_bytes === null ? '' : ` of ${megabytes(state.room.max_bytes)}`}`,
    ...(state.fixed === null ? [] : [state.fixed]),
    '',
    'Waiting to be let in',
    ...(state.waiting.length > 0 ? [] : [state.invited_only ? '  nobody: a key that comes with no invitation is refused' : '  nobody']),
    ...state.waiting.map(
      (one) => `  ${one.role} ${one.key}  asked ${one.times} times, last ${since(one.last_ms)}${one.taken_out_ms === undefined ? '' : `; blocked ${since(one.taken_out_ms)}`}`,
    ),
    '',
    'Donors',
    ...(state.donors.length === 0 ? ['  none let in'] : []),
    ...state.donors.flatMap(({ key, seen_ms, online, offer, jobs, deeds: did }) => [
      `  ${key}  ${seen_ms === null ? 'never seen' : online ? 'online' : `offline, last seen ${since(seen_ms)}`}`,
      ...(offer === null ? [] : [`    ${offer.free_slots} free slot(s); runs ${[...offer.kinds, ...offer.adapters].join(', ') || 'nothing'}; ${jobs.length === 0 ? 'no job' : `on ${jobs.map(short).join(', ')}`}`]),
      ...deeds(did),
    ]),
    '',
    'Projects',
    ...(state.projects.length === 0 ? ['  none let in'] : []),
    ...state.projects.flatMap(({ key, usage, invitation, deeds: did }) => [
      `  ${key}  ${usage.open_jobs} of ${usage.max_open_jobs} open jobs, ${megabytes(usage.bytes)} of ${megabytes(usage.max_bytes)}`,
      `    ${invitation}`,
      ...deeds(did),
    ]),
    ...(state.projects.length > 0 && isLoopback(new URL(state.url).hostname) ? ['  these invitations are good on this machine only: start the node with --public-url <https URL>'] : []),
    '',
    'Invitations for one machine',
    ...(state.invitations.length === 0 ? ['  none given'] : []),
    ...state.invitations.map(
      (one) =>
        `  ${one.id.slice(0, 8)}  ${one.of}  ${one.state === 'open' ? `open for ${ago(one.until_ms - state.now_ms)} more` : one.used_ms === undefined ? one.state : `used ${since(one.used_ms)} by ${one.used_by}`}`,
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
