// Which agent CLI takes a turn of a job, and the session it goes on with: the same wherever it runs.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Followup, Job } from '../protocol/index.ts';
import type { AgentAdapter, AgentTurn } from './adapters/adapter.ts';
import type { DiskWorkspace } from './disk-workspace.ts';

/** Where the agent's session is kept in the job's folder, for its follow-ups. */
const SESSION_FILE = 'agent.json';

type Where = 'docker' | 'host';

interface Saved {
  adapter: string;
  session: string;
  where: Where;
}

export interface Turn {
  adapter: AgentAdapter;
  turn: AgentTurn;
}

/** The first adapter the job accepts, or for a follow-up the one that has its session. Throws when there is none. */
export function turnFor(job: Job, adapters: AgentAdapter[], space: DiskWorkspace, where: Where, tools: string[], followup?: Followup): Turn {
  const { run } = job;
  if (run.kind !== 'agent') throw new Error('not an agent job');
  const accepted = run.adapters.flatMap((name) => adapters.find((adapter) => adapter.name === name) ?? []);
  if (accepted.length === 0) throw new Error(`this donor has no adapter for ${run.adapters.join(', ')}`);
  let adapter = accepted[0]!;
  let session: string | null = null;
  if (followup !== undefined) {
    const saved = savedSession(space.dir);
    const same = accepted.find((candidate) => candidate.name === saved?.adapter);
    // A session lives in the HOME the CLI had: another place does not have it.
    if (saved === null || same === undefined || saved.where !== where) {
      throw new Error('no session of the first turn to continue: the follow-up cannot reach the same agent');
    }
    [adapter, session] = [same, saved.session];
  }
  const instructions = followup === undefined ? run.instructions : followup.instructions;
  return { adapter, turn: { instructions, session, tools, ...(run.model === undefined ? {} : { model: run.model }) } };
}

export function saveSession(space: DiskWorkspace, saved: Saved): void {
  writeFileSync(join(space.dir, SESSION_FILE), JSON.stringify(saved));
}

export function savedSession(dir: string): Saved | null {
  try {
    const saved = JSON.parse(readFileSync(join(dir, SESSION_FILE), 'utf8')) as Partial<Saved>;
    if (typeof saved.adapter !== 'string' || typeof saved.session !== 'string') return null;
    return { adapter: saved.adapter, session: saved.session, where: saved.where ?? 'host' };
  } catch {
    return null;
  }
}
