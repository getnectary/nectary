// The file of the keys a node lets in, what they are called, and the invitations given: read by the node that
// runs, changed by its page and by the setup commands, and by hand. All in one file, so that an invitation is
// used up and its key let in by the same write.

import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Clock } from '../ports.ts';
import { NAME, type Admitted, type InvitationChange, type Invitations, type Joined, type NewInvitation, type Role } from '../node/index.ts';
import { fingerprint, isKeyId, NectaryError, type KeyId } from '../protocol/index.ts';
import { writeJson } from './common.ts';

const LISTS = { project: 'projects', donor: 'donors' } as const;
/** Invitations not used yet, at most, of one project, and of the operator: more than that were given by mistake. */
export const MAX_OPEN_INVITATIONS = 100;
/** How long one that is over stays: for its project to learn who came by it, and for the operator to look back. */
const KEEP_MS = 30 * 24 * 3_600_000;

const keyId = z.custom<KeyId>(isKeyId, 'not a key id');
const GivenSchema = z.object({
  /** The hash of its token: the token itself is kept nowhere. */
  id: z.string().regex(/^[0-9a-f]{64}$/),
  /** Whose donor it lets in. Missing: it lets in a project. */
  project: keyId.optional(),
  name: z.string().regex(NAME).optional(),
  given_ms: z.number(),
  until_ms: z.number(),
  taken_back_ms: z.number().optional(),
  /** By which key. A file may still have it as `donor`, from when only donors came by invitation. */
  used: z.preprocess((raw) => (typeof raw === 'object' && raw !== null && 'donor' in raw ? { ...raw, key: raw.donor } : raw), z.object({ key: keyId, at_ms: z.number(), proof: z.string().optional() })).optional(),
});
export type Given = z.infer<typeof GivenSchema>;

const NamesSchema = z.record(keyId, z.string().regex(NAME));

export interface AdmittedFile extends Admitted {
  invitations: Given[];
  /** What some of the keys are called, let in or not. */
  names: Record<KeyId, string>;
}

/** What a key is called at this node: its name, or its fingerprint. */
export const calledIn = ({ names }: AdmittedFile, key: KeyId): string => names[key] ?? fingerprint(key);

/** The admitted keys as their file holds them. Throws, naming the first thing wrong. */
export function parseAdmitted(text: string): AdmittedFile {
  const raw = JSON.parse(text) as { projects?: unknown; donors?: unknown; invitations?: unknown; names?: unknown } | null;
  const list = (name: 'projects' | 'donors'): KeyId[] => {
    const keys = raw?.[name];
    if (!Array.isArray(keys)) throw new Error(`"${name}" must be a list of key ids`);
    const bad = keys.find((key) => !isKeyId(key));
    if (bad !== undefined) throw new Error(`"${name}" holds what is not a key id: ${String(bad)}`);
    return keys as KeyId[];
  };
  const given = z.array(GivenSchema).safeParse(raw?.invitations ?? []);
  if (!given.success) throw new Error(`"invitations" is not as nectary wrote it, at ${given.error.issues[0]?.path.join('.') ?? ''}`);
  const names = NamesSchema.safeParse(raw?.names ?? {});
  if (!names.success) throw new Error(`"names" is by key id, each of letters, digits, ".", "_" and "-", 40 at most: ${names.error.issues[0]?.path.join('.') ?? ''}`);
  return { projects: list('projects'), donors: list('donors'), invitations: given.data, names: names.data };
}

/**
 * Writes what `next` makes of the file, made if missing; null leaves it alone. True when it was written.
 * Throws, and leaves the file as it is, when what it holds is not good: its owner may be in the middle of an edit.
 */
function edit(file: string, next: (now: AdmittedFile) => Partial<AdmittedFile> | null): boolean {
  let text: string;
  let now: AdmittedFile;
  try {
    text = existsSync(file) ? readFileSync(file, 'utf8') : '{"projects":[],"donors":[]}';
    now = parseAdmitted(text);
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const change = next(now);
  if (change === null) return false;
  writeJson(file, { ...(JSON.parse(text) as Record<string, unknown>), ...change });
  return true;
}

/**
 * Puts a key in the file or takes it out. True when that changed it. `name`: what one that is let in is called,
 * when the name is free.
 */
export function changeAdmitted(file: string, role: Role, key: KeyId, letIn: boolean, name?: string): boolean {
  const list = LISTS[role];
  return edit(file, (now) => {
    if (now[list].includes(key) === letIn) return null;
    return { [list]: letIn ? [...now[list], key] : now[list].filter((other) => other !== key), ...(letIn && isFree(now, key, name) ? { names: { ...now.names, [key]: name } } : {}) };
  });
}

/**
 * Whether a key may take a name it brings: the name is told by whoever asks, and is shown to whoever runs the node. So
 * it never takes the place of the one a key has, and is not given while another key that is let in is called so.
 */
function isFree(file: AdmittedFile, key: KeyId, name: string | undefined): name is string {
  if (name === undefined || file.names[key] !== undefined) return false;
  return !(Object.entries(file.names) as Array<[KeyId, string]>).some(([other, called]) => other !== key && called === name && (file.projects.includes(other) || file.donors.includes(other)));
}

/** As what it lets a key in. */
export const roleOf = (one: Given): Role => (one.project === undefined ? 'project' : 'donor');

export type GivenState = 'open' | 'used' | 'taken back' | 'past its time';

export function stateOf(one: Given, nowMs: number): GivenState {
  if (one.used !== undefined) return 'used';
  if (one.taken_back_ms !== undefined) return 'taken back';
  return one.until_ms <= nowMs ? 'past its time' : 'open';
}

export interface FileInvitationsOptions {
  file: string;
  clock: Clock;
  /** The file as the node last took it up: a token that is not good never touches the disk. */
  now: () => AdmittedFile;
  /** Has the node take up the file at once. */
  takeUp: () => void;
  /** Told of each change, for the node's log. Never of a token. */
  say: (line: string) => void;
}

/** The invitations of a node, in the file of its keys. */
export class FileInvitations implements Invitations {
  private readonly options: FileInvitationsOptions;

  constructor(options: FileInvitationsOptions) {
    this.options = options;
  }

  refusal(id: string, key: KeyId): string | null {
    return this.refusalIn(this.options.now(), id, key);
  }

  use(id: string, key: KeyId, proof: string | null): void {
    const now = this.options.clock.nowMs();
    const changed = this.edit((file) => {
      // Looked at again: the file may have changed since the node last took it up.
      const refusal = this.refusalIn(file, id, key);
      if (refusal !== null) throw new NectaryError('forbidden', refusal);
      const one = file.invitations.find((given) => given.id === id)!;
      if (one.used !== undefined) return null;
      const used = { key, at_ms: now, ...(proof === null ? {} : { proof }) };
      const list = LISTS[roleOf(one)];
      const named = isFree(file, key, one.name);
      return {
        [list]: file[list].includes(key) ? file[list] : [...file[list], key],
        invitations: file.invitations.map((given) => (given === one ? { ...one, used } : given)),
        ...(named ? { names: { ...file.names, [key]: one.name! } } : {}),
      };
    });
    if (!changed) return;
    const file = this.options.now();
    this.options.say(`let in by invitation ${id.slice(0, 8)}: ${roleOf(file.invitations.find((given) => given.id === id)!) === 'project' ? 'queen' : 'worker'} ${calledIn(file, key)} ${key}`);
  }

  joined(project: KeyId): Joined[] {
    const { donors, invitations } = this.options.now();
    return invitations.flatMap(({ id, project: of, used }) =>
      of !== project || used === undefined || !donors.includes(used.key) ? [] : [{ id, donor: used.key, at_ms: used.at_ms, ...(used.proof === undefined ? {} : { proof: used.proof }) }],
    );
  }

  give({ id, project, for_ms, name }: NewInvitation): boolean {
    const now = this.options.clock.nowMs();
    const changed = this.edit((file) => {
      const one = file.invitations.find((given) => given.id === id);
      if (one !== undefined) {
        if ((one.project ?? null) === project) return null;
        throw new NectaryError('state_conflict', 'an invitation of somebody else has that id');
      }
      if (project !== null && !file.projects.includes(project)) throw new NectaryError('forbidden', 'this key is not let in to this node');
      const kept = file.invitations.filter((given) => stateOf(given, now) === 'open' || now - (given.used?.at_ms ?? given.taken_back_ms ?? given.until_ms) < KEEP_MS);
      if (kept.filter((given) => (given.project ?? null) === project && stateOf(given, now) === 'open').length >= MAX_OPEN_INVITATIONS) {
        throw new NectaryError('quota_exceeded', `${MAX_OPEN_INVITATIONS} invitations are not used yet, the most there may be: whoever runs the node can take some back`);
      }
      const given: Given = { id, ...(project === null ? {} : { project }), ...(name === undefined ? {} : { name }), given_ms: now, until_ms: now + for_ms };
      return { invitations: [...kept, given] };
    });
    const whom = name === undefined ? '' : ` ${name}`;
    if (changed) this.options.say(`invitation ${id.slice(0, 8)} given, for ${project === null ? `a queen${whom}` : `a worker${whom} of ${calledIn(this.options.now(), project)}`}`);
    return changed;
  }

  /** What the operator changes. True when it changed something. */
  change(change: InvitationChange): boolean {
    if (change.action === 'give') return this.give({ id: change.id, project: null, for_ms: change.for_ms, ...(change.name === undefined ? {} : { name: change.name }) });
    const now = this.options.clock.nowMs();
    const changed = this.edit((file) => {
      const one = file.invitations.find((given) => given.id === change.id);
      if (one === undefined) throw new NectaryError('not_found', 'no such invitation');
      if (one.used !== undefined) throw new NectaryError('state_conflict', `it was used by ${one.used.key}: block that ${roleOf(one) === 'project' ? 'queen' : 'worker'} instead`);
      return one.taken_back_ms !== undefined ? null : { invitations: file.invitations.map((given) => (given === one ? { ...one, taken_back_ms: now } : given)) };
    });
    if (changed) this.options.say(`invitation ${change.id.slice(0, 8)} taken back`);
    return changed;
  }

  private refusalIn(file: AdmittedFile, id: string, key: KeyId): string | null {
    const one = file.invitations.find((given) => given.id === id);
    if (one === undefined) return 'the node knows no such invitation: ask for another';
    // Whoever is told the rest has shown its token.
    if (one.used?.key === key) return file[LISTS[roleOf(one)]].includes(key) ? null : 'this key came in by this invitation and was taken out since: ask whoever runs the node';
    const state = stateOf(one, this.options.clock.nowMs());
    if (state === 'used') return 'the invitation was used by another machine, and lets in one: ask for another';
    if (state !== 'open') return `the invitation is ${state}: ask for another`;
    return one.project === undefined || file.projects.includes(one.project) ? null : 'the queen of the invitation is no longer let in to the node';
  }

  private edit(next: (now: AdmittedFile) => Partial<AdmittedFile> | null): boolean {
    let changed: boolean;
    try {
      changed = edit(this.options.file, next);
    } catch (error) {
      if (error instanceof NectaryError) throw error;
      this.options.say(`an invitation could not be changed: ${error instanceof Error ? error.message : String(error)}`);
      throw new NectaryError('unavailable', 'the list of keys of the node cannot be changed now: its operator is told');
    }
    if (changed) this.options.takeUp();
    return changed;
  }
}
