// What the jobs that wait ask of a worker beyond its policy, and its owner's leave for one of them: from the terminal
// with `nectary allow`, or from the worker's page. A leave is for that job alone, or for every job of that queen from
// then on; which of the two is the decision, so neither is ever the default.

import { readFileSync } from 'node:fs';
import { printable } from '../bridge/index.ts';
import { mayComeFrom, parsePolicy } from '../worker/index.ts';
import { NAME, setupId } from '../node/index.ts';
import type { Clock } from '../ports.ts';
import { isKeyId, MAX_SETUP_CHARS, NectaryError, sha256Hex, utf8, type KeyId } from '../protocol/index.ts';
import { writeJson } from './common.ts';

/** How many jobs a worker keeps a leave of their own for: the oldest go first, and by then they are long done. */
const GRANTS_KEPT = 32;
/** The node goes on naming a job for a moment after its leave, until the worker told it what it takes now. */
const SETTLES_MS = 30_000;

export interface Ask {
  job_id: string;
  queen: KeyId;
  hosts: string[];
  image?: string;
  /** The setup the job brings, whole: its owner reads it before saying yes. */
  setup?: string;
  queen_name?: string;
}

export type Leave = 'once' | 'always';

type Json = Record<string, unknown>;
interface Lent {
  egress?: 'any' | string[];
  images?: 'any';
  setups?: 'any' | string[];
}

/** What the node says the waiting jobs ask of this worker: its word, so every part is checked for its shape before it is shown or kept. */
export function asksIn(told: unknown): Ask[] {
  if (!Array.isArray(told)) return [];
  return told.flatMap((one: Partial<Ask> | null): Ask[] => {
    if (one === null || typeof one.job_id !== 'string' || !/^[0-9a-f]{32}$/.test(one.job_id) || !isKeyId(one.queen) || !Array.isArray(one.hosts)) return [];
    if (one.hosts.some((host) => typeof host !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(host))) return [];
    if (one.image !== undefined && (typeof one.image !== 'string' || !/^[A-Za-z0-9._:/@-]{1,512}$/.test(one.image))) return [];
    if (one.setup !== undefined && (typeof one.setup !== 'string' || one.setup === '' || one.setup.length > MAX_SETUP_CHARS)) return [];
    const queen_name = typeof one.queen_name === 'string' && NAME.test(one.queen_name) ? one.queen_name : undefined;
    return [{ job_id: one.job_id, queen: one.queen, hosts: one.hosts, ...(one.image === undefined ? {} : { image: one.image }), ...(one.setup === undefined ? {} : { setup: one.setup }), ...(queen_name === undefined ? {} : { queen_name }) }];
  });
}

/** Of everything that is asked: a leave given on a page is for what that page showed, and for nothing that came in its place. */
export const markOf = ({ job_id, queen, hosts, image, setup }: Ask): string => sha256Hex(utf8(JSON.stringify([job_id, queen, hosts, image ?? null, setup ?? null])));

/** What is not seen, or has the rest read in another order than it runs: a script with it is not the one that is shown. */
const UNSEEN = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]|[\u{e0000}-\u{e0fff}]/gu;

/** A setup as its owner reads it: every line of it, with nothing that moves the cursor, and what hides given by its number. */
export const readable = (setup: string): string[] =>
  setup.split('\n').map((line) => printable(line.replaceAll('\t', '    ').replaceAll('\r', '<U+000D>')).replace(UNSEEN, (one) => `<U+${one.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`));

export const wants = ({ hosts, image, setup }: Ask): string =>
  [...(hosts.length === 0 ? [] : [`reach ${hosts.join(', ')}`]), ...(image === undefined ? [] : [`run in the image ${image}`]), ...(setup === undefined ? [] : [`have a setup of ${setup.split('\n').length} line(s) run over its image, with the rights to install`])].join(', and ');

/** What was let, in the words of who let it. */
export const letWords = (ask: Ask, how: Leave, anySetup: boolean): string =>
  how === 'once'
    ? wants(ask)
    : [
        ...(ask.hosts.length === 0 ? [] : [`reach ${ask.hosts.join(', ')}`]),
        ...(ask.image === undefined ? [] : ['run in any public image she names']),
        ...(ask.setup === undefined ? [] : [anySetup ? 'have any setup she brings run' : 'have that setup run, and no other']),
      ].join(', and ');

/** The policy with that leave in it. Throws when this machine would not take the job even so. */
export function withLeave(policy: Json, ask: Ask, how: Leave, anySetup: boolean): Json {
  if (ask.image !== undefined && !mayComeFrom(ask.image, policy as { image_registries?: string[] })) throw new NectaryError('forbidden', `${ask.image}: this machine pulls no image from there; the registries it does are in image_registries of its policy`);
  const queens = (policy.queens ?? {}) as Record<string, Lent>;
  const lent = queens[ask.queen];
  if (lent === undefined) throw new NectaryError('forbidden', 'this machine does not work for that queen');
  let next: Json;
  if (how === 'once') {
    const grant = { queen: ask.queen, ...(ask.hosts.length === 0 ? {} : { egress: ask.hosts }), ...(ask.image === undefined ? {} : { image: ask.image }), ...(ask.setup === undefined ? {} : { setup: setupId(ask.setup) }) };
    const others = Object.entries((policy.grants ?? {}) as Json).filter(([id]) => id !== ask.job_id);
    next = { ...policy, grants: Object.fromEntries([...others, [ask.job_id, grant] as const].slice(-GRANTS_KEPT)) };
  } else {
    const reach = lent.egress === 'any' ? 'any' : [...new Set([...(lent.egress ?? []), ...ask.hosts])];
    const setups = ask.setup === undefined ? undefined : lent.setups === 'any' || anySetup ? 'any' : [...new Set([...(lent.setups ?? []), setupId(ask.setup)])];
    next = { ...policy, queens: { ...queens, [ask.queen]: { ...lent, ...(ask.hosts.length === 0 ? {} : { egress: reach }), ...(ask.image === undefined ? {} : { images: 'any' }), ...(setups === undefined ? {} : { setups }) } } };
  }
  parsePolicy(next);
  return next;
}

export interface ApprovalsOptions {
  policyFile: string;
  /** What the node says they ask, as it came. */
  asked: () => Promise<unknown>;
  clock: Clock;
  /** Told once of each job that begins to wait for a leave. */
  onAsk: (ask: Ask) => void;
  /** The policy was written: the worker takes it up now. */
  onChange: (ask: Ask, how: Leave) => void;
}

/** Those that wait, as a worker that runs keeps them for its page. */
export class Approvals {
  private readonly options: ApprovalsOptions;
  private asks: Ask[] = [];
  private looked = -Infinity;
  private looking = false;
  private readonly told = new Set<string>();
  /** Leaves given a moment ago, by what was asked: the same one sent again is no fault. */
  private readonly given = new Map<string, { how: Leave; at_ms: number }>();

  constructor(options: ApprovalsOptions) {
    this.options = options;
  }

  /** Those that wait, as of the last look; it looks again behind if that was more than `afterMs` ago. */
  current(afterMs: number): Ask[] {
    if (this.options.clock.nowMs() - this.looked >= afterMs) void this.look();
    return this.asks.filter((ask) => !this.given.has(markOf(ask)));
  }

  /** Never throws: with a node that does not answer, those known stay. */
  async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    this.looked = this.options.clock.nowMs();
    try {
      const { queens = {} } = this.policy() as { queens?: Json };
      this.asks = asksIn(await this.options.asked()).filter(({ queen }) => queens[queen] !== undefined);
      for (const [mark, { at_ms }] of this.given) if (this.options.clock.nowMs() - at_ms > SETTLES_MS) this.given.delete(mark);
      const waiting = new Set(this.asks.map(markOf));
      for (const mark of this.told) if (!waiting.has(mark)) this.told.delete(mark);
      for (const ask of this.current(Infinity)) {
        if (this.told.has(markOf(ask))) continue;
        this.told.add(markOf(ask));
        this.options.onAsk(ask);
      }
    } catch {
      // Whether the node answers is shown on its own.
    } finally {
      this.looking = false;
    }
  }

  /** `mark`: of what was shown to whoever says yes. A setup is let as that one and no other: any at all is said in a terminal. */
  allow({ job_id, mark, how }: { job_id: string; mark: string; how: Leave }): void {
    if (this.given.get(mark)?.how === how) return;
    const ask = this.asks.find((one) => one.job_id === job_id);
    if (ask === undefined) throw new NectaryError('not_found', 'that job waits for no leave any more', { details: { job_id } });
    if (markOf(ask) !== mark) throw new NectaryError('state_conflict', 'that job asks for something else than what was shown: look again', { details: { job_id } });
    writeJson(this.options.policyFile, withLeave(this.policy(), ask, how, false));
    this.given.set(mark, { how, at_ms: this.options.clock.nowMs() });
    this.options.onChange(ask, how);
  }

  private policy(): Json {
    return JSON.parse(readFileSync(this.options.policyFile, 'utf8')) as Json;
  }
}
