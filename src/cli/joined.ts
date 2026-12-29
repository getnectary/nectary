// The workers that came by this queen's invitations: which were given and not used yet, which were taken, and
// what each worker is called here. The node says who came; only the proof counts, which the node cannot make. So a
// worker is accepted with nobody asked: the person said so when they carried the code to that machine.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpQueenLink, printable } from '../bridge/index.ts';
import type { Joined } from '../node/index.ts';
import { fingerprint, isKeyId, type KeyId, type KeyPair } from '../protocol/index.ts';
import { writeJson } from './common.ts';
import { proofOf, secretFor } from './invitation.ts';
import { readConfig, saveConfig } from './queen-dir.ts';

const FILE = 'joined.json';
/** Past its time an invitation is still asked for once more, later than any two clocks differ. */
const CLOCKS_MS = 3_600_000;
/** Asked on the way to something else: a node that does not answer is told by that, not waited for here. */
const ASK_MS = 5_000;

interface Given {
  id: string;
  until_ms: number;
  name?: string;
}

interface JoinedFile {
  /** Invitations whose worker was accepted: one the queen took out later does not come back by itself. */
  taken: string[];
  given: Given[];
  names: Record<KeyId, string>;
  /** By invitation, the worker that came with it. */
  came: Record<string, KeyId>;
}

function read(dir: string): JoinedFile {
  const file = join(dir, FILE);
  const saved = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Partial<JoinedFile>) : {};
  return { taken: saved.taken ?? [], given: saved.given ?? [], names: saved.names ?? {}, came: saved.came ?? {} };
}

const write = (dir: string, file: JoinedFile): void => writeJson(join(dir, FILE), { ...file });

/** Notes an invitation, so that whoever comes by it is looked for. One noted before stays as it was. Answers until when it is good. */
export function noteGiven(dir: string, one: Given): number {
  const file = read(dir);
  const before = file.given.find(({ id }) => id === one.id);
  if (before !== undefined) return before.until_ms;
  if (!file.taken.includes(one.id)) write(dir, { ...file, given: [...file.given, one] });
  return one.until_ms;
}

export interface GivenRow {
  id: string;
  name?: string;
  /** Until when the line is good; missing once somebody came by it. */
  until_ms?: number;
  /** Who came by it, in short. */
  worker?: string;
}

/** The invitations that are out, and those by which somebody came. */
export function givenIn(dir: string, nowMs: number): GivenRow[] {
  const { given, came, names } = read(dir);
  return [
    ...given.filter(({ until_ms }) => until_ms > nowMs).map(({ id, name, until_ms }) => ({ id, ...(name === undefined ? {} : { name }), until_ms })),
    ...Object.entries(came).map(([id, worker]) => ({ id, worker: fingerprint(worker), ...(names[worker] === undefined ? {} : { name: names[worker] }) })),
  ];
}

/**
 * Has the queen take nobody by the invitation whose id begins so, now or later, whatever the node says of it.
 * `changed`: false when it was used or taken back before. Null when no one invitation begins so.
 */
export function takeBack(dir: string, start: string): { id: string; changed: boolean } | null {
  const file = read(dir);
  const out = file.given.filter(({ id }) => id.startsWith(start));
  const over = file.taken.filter((id) => id.startsWith(start));
  if (start === '' || out.length + over.length !== 1) return null;
  if (out.length === 0) return { id: over[0]!, changed: false };
  const { id } = out[0]!;
  write(dir, { ...file, taken: [...file.taken, id], given: file.given.filter((one) => one.id !== id) });
  return { id, changed: true };
}

/** What the queen calls a worker from now on. */
export function nameWorker(dir: string, worker: KeyId, name: string): void {
  const file = read(dir);
  if (file.names[worker] !== name) write(dir, { ...file, names: { ...file.names, [worker]: name } });
}

export const namesIn = (dir: string): Record<KeyId, string> => read(dir).names;

export interface NewWorker {
  worker: KeyId;
  /** Of the invitation it came by. */
  id: string;
  name?: string;
}

/** Of those who came, the ones not taken before; `proven`: whether each showed that it had a code of this queen. */
export async function newcomers(dir: string, node: string, key: KeyPair, timeoutMs?: number): Promise<Array<Joined & { proven: boolean }>> {
  const { taken } = read(dir);
  const joined = await new HttpQueenLink({ url: node, key, ...(timeoutMs === undefined ? {} : { timeoutMs }) }).joined();
  return joined
    .filter(({ id }) => !taken.includes(id))
    .map((one) => ({ ...one, proven: isKeyId(one.worker) && one.worker !== key.id && one.proof === proofOf(secretFor(key, one.id), one.worker) }));
}

/** Has the queen send work to them from now on. */
export function take(dir: string, workers: Array<{ id: string; worker: KeyId }>): NewWorker[] {
  const config = readConfig(dir);
  if (workers.length === 0 || config === null) return [];
  const { taken, given, names, came } = read(dir);
  const fresh = workers.map(({ id, worker }) => {
    const name = given.find((one) => one.id === id)?.name;
    return { id, worker, ...(name === undefined ? {} : { name }) };
  });
  // The workers first: cut off in between, the same ones are taken again, which changes nothing.
  saveConfig(dir, config.node, [...new Set([...config.workers, ...fresh.map(({ worker }) => worker)])]);
  write(dir, {
    taken: [...taken, ...fresh.map(({ id }) => id)],
    given: given.filter(({ id }) => !fresh.some((one) => one.id === id)),
    names: { ...names, ...Object.fromEntries(fresh.flatMap(({ worker, name }) => (name === undefined ? [] : [[worker, name]]))) },
    came: { ...came, ...Object.fromEntries(fresh.map(({ id, worker }) => [id, worker])) },
  });
  return fresh;
}

export const newWorkerWords = ({ worker, name, id }: NewWorker): string =>
  `${name === undefined ? '' : `${printable(name)}, `}worker ${fingerprint(worker)}, joined with invitation ${id.slice(0, 8)} of this queen, and gets her jobs from now on`;

/**
 * Takes those who came since, when an invitation is out; the node is not asked otherwise. Answers what to tell
 * whoever gives the work: a machine that nobody expected is seen before a job goes to it.
 */
export async function takeJoined(dir: string, node: string, key: KeyPair, nowMs: number): Promise<string[]> {
  if (read(dir).given.length === 0) return [];
  const came = await newcomers(dir, node, key, ASK_MS);
  // Only by one that is still out: when it is over, and that only one key came by it, is not left to the node to say.
  const out = read(dir).given.filter(({ until_ms }) => until_ms + CLOCKS_MS > nowMs);
  const fresh = take(dir, came.filter(({ id, proven }, at) => proven && out.some((one) => one.id === id) && came.findIndex((other) => other.proven && other.id === id) === at));
  const file = read(dir);
  const open = file.given.filter(({ until_ms }) => until_ms + CLOCKS_MS > nowMs);
  if (open.length < file.given.length) write(dir, { ...file, given: open });
  return fresh.map(newWorkerWords);
}
