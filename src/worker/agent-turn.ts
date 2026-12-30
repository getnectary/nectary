// Which agent CLI takes a turn of a job, and the session it goes on with: the same wherever it runs.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Followup, Job } from '../protocol/index.ts';
import type { AgentAdapter, AgentTurn } from './adapters/adapter.ts';
import { withContext } from './context.ts';
import type { DiskWorkspace } from './disk-workspace.ts';

/** Where the agent's session is kept in the job's folder, for its follow-ups. */
const SESSION_FILE = 'agent.json';
/** The follow-ups given with no session to hold them, for the next one if that fails too. */
const ASKED_FILE = 'asked.json';
const NO_SESSION_NOTE =
  'An earlier run of this work ended before it was finished, and you do not have its session. What it had done is in this folder: look at it first, and go on from there.';

type Where = 'docker' | 'host';

interface Saved {
  adapter: string;
  session: string;
  /** The model the first turn ran on, when it was named: a follow-up goes on with it, whatever the policy prefers by then. */
  model?: string;
  where: Where;
}

export interface Turn {
  adapter: AgentAdapter;
  turn: AgentTurn;
}

/**
 * The first adapter the job accepts, or for a follow-up the one that has its session, set up for the provider
 * of the model the job asks for: its first when it names none. Throws when there is none. A run that failed early may
 * have left no session: its follow-up starts one, in the same folder, with all that was asked so far.
 */
export function turnFor(job: Job, adapters: AgentAdapter[], space: DiskWorkspace, where: Where, tools: string[], followup?: Followup): Turn {
  const { run } = job;
  if (run.kind !== 'agent') throw new Error('not an agent job');
  const serving = (model: string | undefined): AgentAdapter[] =>
    run.adapters.flatMap((name) => adapters.find((adapter) => adapter.name === name && (model === undefined || adapter.models === undefined || adapter.models.includes(model))) ?? []);
  const accepted = serving(run.model);
  if (accepted.length === 0) throw new Error(`this worker has no adapter for ${run.adapters.join(', ')}${run.model === undefined ? '' : ` with the model ${run.model}`}`);
  let adapter = accepted[0]!;
  let model = run.model ?? adapter.models?.[0];
  let session: string | null = null;
  const saved = followup === undefined ? null : savedSession(space.dir);
  if (saved !== null) {
    const same = serving(saved.model ?? run.model).find((candidate) => candidate.name === saved.adapter);
    // A session lives in the HOME the CLI had: another place does not have it.
    if (same === undefined || saved.where !== where) {
      throw new Error('no session of the first turn to continue: the follow-up cannot reach the same agent');
    }
    [adapter, session, model] = [same, saved.session, saved.model ?? run.model];
  }
  const instructions =
    followup === undefined ? run.instructions : session !== null ? followup.instructions : [run.instructions, NO_SESSION_NOTE, ...askedSoFar(space.dir, followup)].join('\n\n');
  return { adapter, turn: { instructions, session, tools, ...(model === undefined ? {} : { model }) } };
}

/** The follow-ups no session holds, this one last. By seq, so one that comes twice is said once. */
function askedSoFar(dir: string, { seq, instructions }: Followup): string[] {
  const path = join(dir, ASKED_FILE);
  let before: Array<{ seq: number; text: string }> = [];
  try {
    const read = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (Array.isArray(read)) before = read.filter((one) => typeof one?.seq === 'number' && typeof one?.text === 'string' && one.seq < seq);
  } catch {
    // None yet.
  }
  const asked = [...before, { seq, text: instructions }];
  writeFileSync(path, JSON.stringify(asked));
  return asked.map(({ text }) => text);
}

/** The most a container lets its work use. */
export interface Room {
  cpu: number;
  memory_mb: number;
}

/** From inside a container most programs still see every processor of the machine, and an agent would plan its work by those. */
function roomNote({ cpu, memory_mb }: Room): string {
  return `You have ${cpu} CPU${cpu === 1 ? '' : 's'} and ${memory_mb} MB of memory here. Programs that count the processors of the machine may find more: tell them ${cpu} (-j, --threads), and start no more than that at once.`;
}

/**
 * The turn with what the job brings to work by, and with the `room` it has when it is in a container. Only once its
 * inputs are in place, and only where a session starts: a follow-up that goes on in one has it already, and by then the
 * agent may have put anything in that folder.
 */
export function contextTurn(turn: AgentTurn, job: Job, space: DiskWorkspace, room?: Room): AgentTurn {
  if (job.run.kind !== 'agent' || turn.session !== null) return turn;
  const instructions = withContext(turn.instructions, job.run.context, space.work);
  return { ...turn, instructions: room === undefined ? instructions : `${roomNote(room)}\n\n${instructions}` };
}

export function saveSession(space: DiskWorkspace, { adapter, turn }: { adapter: string; turn: AgentTurn }, session: string, where: Where): void {
  const saved: Saved = { adapter, session, where, ...(turn.model === undefined ? {} : { model: turn.model }) };
  writeFileSync(join(space.dir, SESSION_FILE), JSON.stringify(saved));
}

export function savedSession(dir: string): Saved | null {
  try {
    const saved = JSON.parse(readFileSync(join(dir, SESSION_FILE), 'utf8')) as Partial<Saved>;
    if (typeof saved.adapter !== 'string' || typeof saved.session !== 'string') return null;
    return { adapter: saved.adapter, session: saved.session, where: saved.where ?? 'host', ...(typeof saved.model === 'string' ? { model: saved.model } : {}) };
  } catch {
    return null;
  }
}
