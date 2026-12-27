// A job as a task of MCP (the extension `io.modelcontextprotocol/tasks`): what `wait` answers to a client that keeps
// tasks, and what that client asks of it afterwards. The task is the job and nothing of it is stored: its id carries the
// job's, so a bridge started since answers for it as the one that made it would.

import { asNectaryError, isSettled } from '../protocol/index.ts';
import type { JobView } from './bridge.ts';
import type { BridgeCalls } from './calls.ts';
import { INVALID_PARAMS, RpcError } from './lines.ts';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';

/** The extension allows 1024; Claude Code before 2.1.332 refuses a task whose id is longer than this. */
const MAX_TASK_ID = 128;
const JOB_ID = /^[0-9a-f]{32}$/;
/** What the client of the queen's service makes up for a start that brought no request id: it names nothing. */
const MADE_UP = /^once-[0-9a-f]{32}$/;

const YOUNG_MS = 60_000;
const POLL_YOUNG_MS = 2_000;
const POLL_MS = 10_000;

const LEFT = 'No longer followed. The job was not stopped and goes on by itself: status says how it is, the stop tool ends it, and wait follows it again.';

interface Times {
  createdAt: string;
  lastUpdatedAt: string;
}

export interface Task extends Times {
  taskId: string;
  status: 'working' | 'completed' | 'cancelled';
  statusMessage: string;
  ttlMs: null;
  pollIntervalMs: number;
  /** Of a completed one: what the call would have answered. */
  result?: Record<string, unknown>;
}

/** The person sees the row by this id, so the name the job was given goes first; the job's own id is always its end. */
export function taskIdOf(jobId: string, requestId?: string): string {
  if (requestId === undefined || !/^[\x21-\x7e]+$/.test(requestId) || MADE_UP.test(requestId)) return jobId;
  const named = `${requestId}.${jobId}`;
  return named.length <= MAX_TASK_ID ? named : jobId;
}

/** The job of a task id, or null. The name before it is not checked: a job that was closed no longer has one. */
export function jobOfTask(taskId: unknown): string | null {
  return typeof taskId === 'string' ? (/^(?:[\x21-\x7e]+\.)?([0-9a-f]{32})$/.exec(taskId)?.[1] ?? null) : null;
}

/** The last instant ISO 8601 writes with four digits of year. */
const LAST_MS = 253_402_300_799_999;

/** An instant in ISO 8601, by arithmetic: only `src/runtime` may have a `Date`. */
export function isoTime(ms: number): string {
  const at = Math.floor(Math.min(LAST_MS, Math.max(0, ms)));
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  // Years counted from the 1st of March end in the leap day, so that no month before it depends on it. 719468: from 0000-03-01 to 1970-01-01.
  const days = Math.floor(at / 86_400_000) + 719_468;
  const era = Math.floor(days / 146_097);
  const dayOfEra = days % 146_097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1_460) + Math.floor(dayOfEra / 36_524) - Math.floor(dayOfEra / 146_096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const fromMarch = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * fromMarch + 2) / 5) + 1;
  const month = fromMarch < 10 ? fromMarch + 3 : fromMarch - 9;
  const year = era * 400 + yearOfEra + (month <= 2 ? 1 : 0);
  const inDay = at % 86_400_000;
  const time = `${pad(Math.floor(inDay / 3_600_000))}:${pad(Math.floor(inDay / 60_000) % 60)}:${pad(Math.floor(inDay / 1_000) % 60)}.${pad(inDay % 1_000, 3)}`;
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${time}Z`;
}

/** A job's own times, by the node's clock. */
function timesOf({ since_ms, timeline }: JobView): Times {
  return { createdAt: isoTime(timeline[0]?.at_ms ?? since_ms), lastUpdatedAt: isoTime(since_ms) };
}

/** Before anything was heard of the job there is no time to give, and the protocol asks for one. */
const NO_TIMES: Times = { createdAt: isoTime(0), lastUpdatedAt: isoTime(0) };

const notFound = (): RpcError => new RpcError(INVALID_PARAMS, 'Failed to retrieve task: Task not found');

export class JobTasks {
  private readonly bridge: BridgeCalls;
  private readonly settledAnswer: (view: JobView) => Record<string, unknown>;
  /** The last heard of each job that goes on, to say while the node is silent. */
  private readonly heard = new Map<string, { times: Times; summary: string }>();
  /** Jobs whose task was cancelled, until a `wait` follows them again. In memory only: see `cancel`. */
  private readonly left = new Map<string, Times>();

  /** `settledAnswer`: what `wait` answers of a job that settled. */
  constructor(bridge: BridgeCalls, settledAnswer: (view: JobView) => Record<string, unknown>) {
    this.bridge = bridge;
    this.settledAnswer = settledAnswer;
  }

  /**
   * The task of a job from now on. Always `working`, of a job that ended too: how it is comes with the first `get`.
   * An error that asking again would not mend is thrown, as `wait` does for any client: there is nothing to follow.
   */
  async follow(jobId: string): Promise<Task> {
    let task: Task;
    let requestId: string | undefined;
    try {
      const view = await this.bridge.status(jobId);
      requestId = view.request_id;
      task = this.taskOf(jobId, view);
    } catch (thrown) {
      const error = asNectaryError(thrown);
      if (!error.retryable || !JOB_ID.test(jobId)) throw error;
      task = this.unheard(jobId, error.code);
    }
    this.left.delete(jobId);
    const { result: _, ...seed } = task;
    return { ...seed, taskId: taskIdOf(jobId, requestId), status: 'working' };
  }

  /** How the job goes. Only a job the node does not have is an error: any other trouble is said, and the task goes on. */
  async get(taskId: unknown): Promise<Task> {
    const jobId = jobOfTask(taskId);
    if (jobId === null) throw notFound();
    const task = await this.look(jobId);
    return { ...task, taskId: taskId as string };
  }

  /**
   * Stops following the job and leaves it running: a cancelled agent job keeps no folder, and whoever stops a row called
   * "wait" must not lose hours of work by it. For a cancel that ends the job, this is the one place: call `bridge.stop`.
   */
  async cancel(taskId: unknown): Promise<void> {
    const { status, createdAt, lastUpdatedAt } = await this.get(taskId);
    // One that ended has its result to give, and stays completed.
    if (status === 'working') this.left.set(jobOfTask(taskId)!, { createdAt, lastUpdatedAt });
  }

  private async look(jobId: string): Promise<Task> {
    const left = this.left.get(jobId);
    if (left !== undefined) return { taskId: jobId, status: 'cancelled', statusMessage: LEFT, ...left, ttlMs: null, pollIntervalMs: POLL_MS };
    try {
      return this.taskOf(jobId, await this.bridge.status(jobId));
    } catch (thrown) {
      const { code } = asNectaryError(thrown);
      if (code !== 'not_found') return this.unheard(jobId, code);
      this.heard.delete(jobId);
      throw notFound();
    }
  }

  private taskOf(jobId: string, view: JobView): Task {
    const times = timesOf(view);
    const settled = isSettled(view.state);
    if (settled) this.heard.delete(jobId);
    else this.heard.set(jobId, { times, summary: view.summary });
    const age = view.since_ms + view.in_state_ms - (view.timeline[0]?.at_ms ?? view.since_ms);
    return {
      taskId: jobId,
      status: settled ? 'completed' : 'working',
      statusMessage: view.summary,
      ...times,
      ttlMs: null,
      pollIntervalMs: age < YOUNG_MS ? POLL_YOUNG_MS : POLL_MS,
      ...(settled ? { result: this.settledAnswer(view) } : {}),
    };
  }

  /** The status could not be read. The code alone is said of why: the message of an error may be the node's text. */
  private unheard(jobId: string, code: string): Task {
    const last = this.heard.get(jobId);
    const why = code === 'unavailable' ? 'The node cannot be reached now' : `The status of the job cannot be read now (${code})`;
    return {
      taskId: jobId,
      status: 'working',
      statusMessage: `${why}; the job does not stop for that, and is asked for again.${last === undefined ? '' : ` Last heard: ${last.summary}`}`,
      ...(last?.times ?? NO_TIMES),
      ttlMs: null,
      pollIntervalMs: POLL_MS,
    };
  }
}
