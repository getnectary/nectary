// Runs a job directly on the worker's machine: for a queen the worker's owner trusts that far
// (policy sandbox `host`), never by default. A `command` job runs its `argv`; an `agent` job runs
// the first CLI it accepts that this worker has an adapter for. No shell, in the job's folder, with
// an environment that holds only PATH, a TMPDIR of the job's own, and HOME (the job's own for a
// command; for an agent, what its adapter says).
//
// Each run is a process group of its own, so wall time and cancel end everything it started, and
// so does its own end: nothing it left behind keeps running on the worker's machine.

import { spawn, type ChildProcess } from 'node:child_process';
import { constants as os } from 'node:os';
import { join } from 'node:path';
import { NectaryError, type Followup, type Job } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import type { AgentAdapter, AgentReader, AgentTurn } from './adapters/adapter.ts';
import { contextTurn, savedSession, saveSession, turnFor } from './agent-turn.ts';
import { DiskWorkspace } from './disk-workspace.ts';
import type { RunHandle, RunOutcome, Runner, Workspace } from './runner.ts';

export interface HostRunnerOptions {
  clock: Clock;
  /** PATH the work sees. Defaults to the worker's own. */
  path?: string;
  /** Between asking the work to stop and killing what is left. */
  graceMs?: number;
  /** Agent CLIs this worker drives, as they are set up when a run starts. Without one, agent jobs end `crashed`. */
  adapters?: AgentAdapter[] | (() => AgentAdapter[]);
  /** What an agent may run for a job, from the worker's policy. Default: nothing. */
  toolsFor?: (job: Job) => string[];
}

export const DEFAULT_GRACE_MS = 5_000;
/** The final message of a command: the end of what it printed. */
export const MESSAGE_CHARS = 8_000;
/** What a shell answers for a command it cannot find. */
export const NOT_FOUND_CODE = 127;

/** What one run executes and how its output is read. */
interface Plan {
  argv: string[];
  env: Record<string, string>;
  stdin: string | null;
  agent: { adapter: string; turn: AgentTurn; reader: AgentReader } | null;
}

export class HostRunner implements Runner {
  private readonly clock: Clock;
  private readonly path: string;
  private readonly graceMs: number;
  private readonly adapters: () => AgentAdapter[];
  private readonly toolsFor: (job: Job) => string[];

  constructor(options: HostRunnerOptions) {
    this.toolsFor = options.toolsFor ?? (() => []);
    this.clock = options.clock;
    this.path = options.path ?? process.env.PATH ?? '/usr/bin:/bin';
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    const adapters = options.adapters ?? [];
    this.adapters = typeof adapters === 'function' ? adapters : () => adapters;
  }

  /** The adapter names this runner can drive, for the worker's policy to check against. */
  get adapterNames(): string[] {
    return this.adapters().map((adapter) => adapter.name);
  }

  run(job: Job, workspace: Workspace, onOutput: (chunk: string) => void, followup?: Followup): RunHandle {
    // On the machine itself a path is the machine's, not the job's: nothing is put at it.
    for (const { name } of followup === undefined ? job.needs.caches : []) onOutput(`nectary: cache ${name}: kept only for jobs in Docker, and this one runs without it\n`);
    let settle: (outcome: RunOutcome) => void = () => undefined;
    let settled = false;
    let began = false;
    let fetchMs: number | null = null;
    const outcome = new Promise<RunOutcome>((resolve) => {
      settle = (value) => {
        if (settled) return;
        settled = true;
        resolve({ ...value, ...(fetchMs === null ? {} : { fetch_ms: fetchMs }), ...(began ? {} : { unbegun: true as const }) });
      };
    });
    let child: ChildProcess | null = null;
    let stopped = false;
    let kill: (() => void) | null = null;

    const signalGroup = (signal: NodeJS.Signals): void => {
      if (child?.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone.
      }
    };
    const stop = (): void => {
      if (settled || stopped) return;
      stopped = true;
      if (child === null) {
        settle({ kind: 'stopped' });
        return;
      }
      signalGroup('SIGTERM');
      kill = this.clock.after(this.graceMs, () => signalGroup('SIGKILL'));
    };

    const refuse = this.refusal(job, workspace, followup);
    if (refuse !== null) {
      settle({ kind: 'crashed', error: refuse });
      return { outcome, stop };
    }
    const space = workspace as DiskWorkspace;
    // Taken now: a policy that changes while the inputs come in is for the next run.
    const tools = this.toolsFor(job);

    void (async () => {
      // A follow-up continues in the folder as the work left it: inputs are put in place once.
      if (followup === undefined) {
        onOutput('nectary: fetching inputs\n');
        const fetchFrom = this.clock.nowMs();
        try {
          await space.stage(job, () => stopped);
          fetchMs = this.clock.nowMs() - fetchFrom;
        } catch (thrown) {
          fetchMs = this.clock.nowMs() - fetchFrom;
          const hash = thrown instanceof NectaryError && thrown.code === 'hash_mismatch';
          settle({
            kind: 'crashed',
            error: `could not put the inputs in place: ${messageOf(thrown)}`,
            reason: hash ? 'input_hash_mismatch' : 'input_fetch_failed',
          });
          return;
        }
      }
      if (stopped) {
        settle({ kind: 'stopped' });
        return;
      }
      let plan: Plan;
      try {
        plan = this.plan(job, space, followup, tools);
      } catch (thrown) {
        settle({ kind: 'crashed', error: messageOf(thrown) });
        return;
      }
      let tail = '';
      const print = (chunk: string): void => {
        if (chunk === '') return;
        tail = (tail + chunk).slice(-MESSAGE_CHARS);
        onOutput(chunk);
      };
      let exitCode: number | null = null;
      const started = spawn(plan.argv[0]!, plan.argv.slice(1), {
        cwd: space.work,
        env: { PATH: this.path, HOME: space.home, TMPDIR: space.tmp, ...plan.env },
        detached: true,
        stdio: [plan.stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      child = started;
      // Not when the program was not there to start.
      began = started.pid !== undefined;
      if (plan.stdin !== null) {
        // A CLI that exits before reading all of it closes the pipe: that is its business.
        started.stdin?.on('error', () => undefined);
        started.stdin?.end(plan.stdin);
      }
      const streams = [
        { stream: started.stdout, read: (text: string) => plan.agent?.reader.stdout(text) ?? text },
        { stream: started.stderr, read: (text: string) => plan.agent?.reader.stderr(text) ?? text },
      ];
      for (const { stream, read } of streams) {
        const decoder = new TextDecoder();
        stream?.on('data', (bytes: Buffer) => print(read(decoder.decode(bytes, { stream: true }))));
        stream?.on('end', () => print(read(decoder.decode())));
      }
      started.on('error', (error: NodeJS.ErrnoException) => {
        kill?.();
        if (error.code === 'ENOENT') settle({ kind: 'exited', code: NOT_FOUND_CODE, message: `command not found: ${plan.argv[0]}` });
        else settle({ kind: 'crashed', error: `could not start ${plan.argv[0]}: ${error.message}` });
      });
      started.on('exit', (code, signal) => {
        // Killed by a signal: the code a shell would report, 128 + its number.
        exitCode = signal === null ? (code ?? 0) : 128 + (os.signals[signal] ?? 0);
        // Whatever it left running would hold its output open and keep working: end it too.
        signalGroup('SIGKILL');
      });
      started.on('close', () => {
        kill?.();
        const { agent } = plan;
        if (agent !== null && agent.reader.session !== null) saveSession(space, agent, agent.reader.session, 'host');
        if (stopped) settle({ kind: 'stopped' });
        else if (agent !== null) settle(agent.reader.end(exitCode ?? 0));
        else settle({ kind: 'exited', code: exitCode ?? 0, message: tail });
      });
    })();

    return { outcome, stop };
  }

  private plan(job: Job, space: DiskWorkspace, followup: Followup | undefined, tools: string[]): Plan {
    const run = job.run;
    if (run.kind === 'command') return { argv: run.argv, env: {}, stdin: null, agent: null };
    const { adapter, turn: asked } = turnFor(job, this.adapters(), space, 'host', tools, followup);
    const turn = contextTurn(asked, job, space);
    return { argv: adapter.command(turn), env: adapter.env(), stdin: adapter.stdin?.(turn) ?? turn.instructions, agent: { adapter: adapter.name, turn, reader: adapter.reader() } };
  }

  /** Has the adapter forget the session of the job in `dir`: called when the folder is dropped. */
  forgetSessionIn(dir: string): void {
    const saved = savedSession(dir);
    // One of a container lived in the job's own folder.
    if (saved === null || saved.where !== 'host') return;
    this.adapters().find((adapter) => adapter.name === saved.adapter)?.forget?.(saved.session, join(dir, 'work'));
  }

  /** Why this runner will not run the job, or null. The worker's policy decides first; this backs it. */
  private refusal(job: Job, workspace: Workspace, followup: Followup | undefined): string | null {
    if (job.run.kind === 'agent' && !job.run.adapters.some((name) => this.adapterNames.includes(name))) {
      return `this worker has no adapter for ${job.run.adapters.join(', ')}`;
    }
    if (job.run.kind === 'command' && followup !== undefined) return 'a command job takes no follow-up';
    if (job.needs.sandbox === 'docker' || job.needs.image !== undefined) return 'this worker runs jobs on its own machine only, not in Docker';
    if (!(workspace instanceof DiskWorkspace)) return 'the host runner needs a workspace on disk';
    return null;
  }
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}
