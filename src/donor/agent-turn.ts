// Which agent CLI takes a turn of a job, and the session it goes on with: the same wherever it runs.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Followup, Job } from '../protocol/index.ts';
import type { AgentAdapter, AgentTurn } from './adapters/adapter.ts';
import { withContext } from './context.ts';
import type { DiskWorkspace } from './disk-workspace.ts';

/** Where the agent's session is kept in the job's folder, for its follow-ups. */
const SESSION_FILE = 'agent.json';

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
 * of the model the job asks for: its first when it names none. Throws when there is none.
 */
export function turnFor(job: Job, adapters: AgentAdapter[], space: DiskWorkspace, where: Where, tools: string[], followup?: Followup): Turn {
  const { run } = job;
  if (run.kind !== 'agent') throw new Error('not an agent job');
  const serving = (model: string | undefined): AgentAdapter[] =>
    run.adapters.flatMap((name) => adapters.find((adapter) => adapter.name === name && (model === undefined || adapter.models === undefined || adapter.models.includes(model))) ?? []);
  const accepted = serving(run.model);
  if (accepted.length === 0) throw new Error(`this donor has no adapter for ${run.adapters.join(', ')}${run.model === undefined ? '' : ` with the model ${run.model}`}`);
  let adapter = accepted[0]!;
  let model = run.model ?? adapter.models?.[0];
  let session: string | null = null;
  if (followup !== undefined) {
    const saved = savedSession(space.dir);
    const same = serving(saved?.model ?? run.model).find((candidate) => candidate.name === saved?.adapter);
    // A session lives in the HOME the CLI had: another place does not have it.
    if (saved === null || same === undefined || saved.where !== where) {
      throw new Error('no session of the first turn to continue: the follow-up cannot reach the same agent');
    }
    [adapter, session, model] = [same, saved.session, saved.model ?? run.model];
  }
  const instructions = followup === undefined ? run.instructions : followup.instructions;
  return { adapter, turn: { instructions, session, tools, ...(model === undefined ? {} : { model }) } };
}

/**
 * The turn with what the job brings to work by. Only once its inputs are in place, and only the first: a follow-up
 * goes on in a session that has it, and by then the agent may have put anything in that folder.
 */
export function contextTurn(turn: AgentTurn, job: Job, space: DiskWorkspace, followup?: Followup): AgentTurn {
  if (job.run.kind !== 'agent' || followup !== undefined) return turn;
  return { ...turn, instructions: withContext(turn.instructions, job.run.context, space.work) };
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
