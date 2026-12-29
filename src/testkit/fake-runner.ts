// A runner that follows a script on the injected clock: no process, no model, same result every run.

import { joined, piecesOf, type Pieces } from '../node/index.ts';
import type { Followup, Job } from '../protocol/index.ts';
import { isSafeRelativePath, NectaryError, utf8 } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import type { FailedReason, RefusedReason, OutFile, RunHandle, RunOutcome, Runner, Workspace } from '../worker/index.ts';

/** Times are in ms from the start of the run. */
export interface FakeScript {
  output?: Array<{ at_ms: number; chunk: string }>;
  /** Written to `out/` at `at_ms`, or right before the end when no time is given. */
  files?: Array<{ name: string; content: string | Uint8Array; at_ms?: number }>;
  end: FakeEnding;
  /** The first this many ms of the script count as fetching inputs, as a real runner reports. */
  fetch_ms?: number;
}

export type FakeEnding =
  | { kind: 'finish'; at_ms: number; message: string }
  | { kind: 'exit'; at_ms: number; code: number; message?: string }
  | { kind: 'crash'; at_ms: number; error: string; reason?: FailedReason; withheld?: true; unbegun?: true }
  | { kind: 'refuse'; at_ms: number; reason: RefusedReason; message: string }
  /** Never ends by itself: only `stop()` settles it. */
  | { kind: 'hang' };

/** Every run of a job, as the runner saw it: for tests that check a job never ran twice. */
export interface FakeRun {
  job_id: string;
  /** 0 for the job's own run, then the seq of the follow-up it continues with. */
  seq: number;
  started_at_ms: number;
}

export class FakeRunner implements Runner {
  readonly runs: FakeRun[] = [];

  private readonly clock: Clock;
  private readonly script: FakeScript | ((job: Job, followup?: Followup) => FakeScript);

  constructor(clock: Clock, script: FakeScript | ((job: Job, followup?: Followup) => FakeScript)) {
    this.clock = clock;
    this.script = script;
  }

  run(job: Job, workspace: Workspace, onOutput: (chunk: string) => void, followup?: Followup): RunHandle {
    const script = typeof this.script === 'function' ? this.script(job, followup) : this.script;
    this.runs.push({ job_id: job.job_id, seq: followup?.seq ?? 0, started_at_ms: this.clock.nowMs() });

    const cancels: Array<() => void> = [];
    let settle!: (outcome: RunOutcome) => void;
    let settled = false;
    const outcome = new Promise<RunOutcome>((resolve) => {
      settle = (value) => {
        if (settled) return;
        settled = true;
        for (const cancel of cancels) cancel();
        resolve(script.fetch_ms === undefined ? value : { ...value, fetch_ms: script.fetch_ms });
      };
    });

    // Events at the same time run in the order output, files, end: a file written "at the end"
    // is in `out/` before the outcome says the run is over.
    const endAt = script.end.kind === 'hang' ? Number.POSITIVE_INFINITY : script.end.at_ms;
    // A step that throws (a bad out/ name, say) ends the run as a crash, as a real process would.
    const at = (ms: number, fn: () => void) =>
      cancels.push(
        this.clock.after(ms, () => {
          if (settled) return;
          try {
            fn();
          } catch (error) {
            settle({ kind: 'crashed', error: error instanceof Error ? error.message : String(error) });
          }
        }),
      );
    for (const { at_ms, chunk } of script.output ?? []) at(at_ms, () => onOutput(chunk));
    for (const file of script.files ?? []) {
      const when = file.at_ms ?? endAt;
      if (!Number.isFinite(when)) continue;
      at(when, () => workspace.writeOut(file.name, typeof file.content === 'string' ? utf8(file.content) : file.content));
    }
    const end = script.end;
    if (end.kind !== 'hang') at(end.at_ms, () => settle(endingOutcome(end)));

    return { outcome, stop: () => settle({ kind: 'stopped' }) };
  }
}

function endingOutcome(end: Exclude<FakeEnding, { kind: 'hang' }>): RunOutcome {
  switch (end.kind) {
    case 'finish':
      return { kind: 'exited', code: 0, message: end.message };
    case 'exit':
      return { kind: 'exited', code: end.code, message: end.message ?? '' };
    case 'refuse':
      return { kind: 'refused', reason: end.reason, message: end.message };
    case 'crash':
      return { kind: 'crashed', error: end.error, ...(end.reason === undefined ? {} : { reason: end.reason }), ...(end.withheld === undefined ? {} : { withheld: end.withheld }), ...(end.unbegun === undefined ? {} : { unbegun: end.unbegun }) };
  }
}

/** A workspace held in memory. Refuses an `out/` name that could leave the folder. */
export class MemoryWorkspace implements Workspace {
  private readonly out = new Map<string, Uint8Array>();

  writeOut(name: string, bytes: Uint8Array): void {
    if (!isSafeRelativePath(name)) throw new NectaryError('bad_request', `not a safe out/ name: ${name}`);
    this.out.set(name, bytes.slice());
  }

  listOut(maxFiles = Number.POSITIVE_INFINITY): OutFile[] {
    const files = [...this.out].map(([name, bytes]) => ({ name, size: bytes.length }));
    return files.slice(0, maxFiles + 1).sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  openOut(name: string, maxBytes = Number.POSITIVE_INFINITY): Pieces | null {
    const bytes = this.out.get(name);
    if (bytes !== undefined && bytes.length > maxBytes) throw new NectaryError('too_large', `out/${name} is over ${maxBytes} bytes`);
    return bytes === undefined ? null : { size: bytes.length, read: () => piecesOf(bytes.slice()) };
  }

  /** All of it at once, for a test to look at. */
  readOut(name: string, maxBytes?: number): Uint8Array | null {
    const file = this.openOut(name, maxBytes);
    return file === null ? null : joined(file);
  }
}
