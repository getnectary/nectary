// The port between the worker and whatever does the work: an agent CLI, a command in an image, or a
// scripted fake in tests. The worker loop only sees this, so it never knows which one it drives.

import type { Pieces } from '../node/index.ts';
import type { Followup, Job, REASONS_BY_STATUS, ResultDraft } from '../protocol/index.ts';

/**
 * The job's own folder on the worker. The runner reads its inputs from it and leaves the
 * deliverable in `out/`; nothing outside it is the job's.
 */
export interface Workspace {
  /** Writes `bytes` to `out/<name>`, replacing a file of that name. `name` is a safe relative path. */
  writeOut(name: string, bytes: Uint8Array): void;
  /**
   * The files in `out/`, by name relative to it, sorted, with their sizes and none of them read.
   * Stops once past `maxFiles`: a longer list than that means "too many", not all of them.
   */
  listOut(maxFiles?: number): OutFile[];
  /**
   * `out/<name>`, to be read, or null when there is no such file. Throws `too_large` past `maxBytes`. A
   * process the job left behind may still write to it: what is read may be more or less than its size.
   */
  openOut(name: string, maxBytes?: number): Pieces | null;
}

export interface OutFile {
  name: string;
  size: number;
}

/**
 * How the work ended. `exited`: the process ended by itself, with its exit code and its final
 * message (an agent's last answer, a command's output tail). `crashed`: the runner could not run
 * or follow it. `refused`: the worker's policy does not let the work start, as seen only once it was looked
 * into. `stopped`: the worker stopped it (wall time, cancel). What each means for the
 * result is the worker's call, not the runner's.
 */
export type RunOutcome = (
  | { kind: 'exited'; code: number; message: string; claimed?: Claimed }
  | { kind: 'crashed'; error: string; reason?: FailedReason; claimed?: Claimed }
  | { kind: 'refused'; reason: RefusedReason; message: string }
  | { kind: 'stopped' }
) & {
  /** Time spent putting the inputs in place before the work began, when the runner fetched any. */
  fetch_ms?: number;
  /** Where the work ran, when the runner has a choice. */
  sandbox?: 'docker' | 'host';
  /** The work never began: what it needs (an input, an image, its CLI) could not be had. Its folder holds nothing of its own. */
  unbegun?: true;
  /** `out/` holds what must not leave this machine: nothing of it is sent. */
  withheld?: true;
};

export type RefusedReason = (typeof REASONS_BY_STATUS)['refused'][number];

/** Why a run that ended `crashed` failed, when the runner knows better than "it crashed". */
export type FailedReason = (typeof REASONS_BY_STATUS)['failed'][number];

/** What the work says about itself (CLI, model, usage): reported as the worker's claim, not checked. */
export type Claimed = NonNullable<ResultDraft['claimed']>;

export interface RunHandle {
  /** Settles once, when the work ends. A run that hangs never settles until `stop()`. */
  readonly outcome: Promise<RunOutcome>;
  /** Ends the work now. The outcome becomes `stopped` unless it had already settled; safe to repeat. */
  stop(): void;
}

export interface Runner {
  /**
   * Starts the work and returns at once. `onOutput` gets each piece of output as it is printed,
   * in order: what the worker shows in its heartbeats. With `followup`, the work continues the
   * job's earlier run in the same workspace and, for an agent, the same session.
   */
  run(job: Job, workspace: Workspace, onOutput: (chunk: string) => void, followup?: Followup): RunHandle;
  /** Where `run` would put the job now, for a runner with a choice. */
  sandboxFor?(job: Job): 'docker' | 'host';
}
