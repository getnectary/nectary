// What the host runner needs to drive one agent CLI: the command for a turn, the environment it
// must see, and a reader that turns its output into lines a person can follow and, at the end,
// into an outcome. Adapters are tested against recorded output: no CLI runs in `pnpm check`.

import type { RunOutcome } from '../runner.ts';

export interface AgentTurn {
  /** On stdin where the CLI reads it there: text from anyone must never become a flag. */
  instructions: string;
  /** The CLI's own session to continue, for a follow-up; null for a job's first turn. */
  session: string | null;
  model?: string;
  /** What the worker lets the agent run for this job's queen, in the CLI's rule syntax. */
  tools?: string[];
}

export interface AgentAdapter {
  /** As jobs name it in `run.adapters`. A CLI with several providers behind it is an adapter for each, all of this name. */
  readonly name: string;
  /** The models it serves, the one for a job that names none first. Missing: any. */
  readonly models?: readonly string[];
  /** argv for one turn, run in the job's `work` folder. Throws when it cannot honour the turn's `tools`. */
  command(turn: AgentTurn): string[];
  /** What the CLI gets on stdin. Default: the instructions as they are. */
  stdin?(turn: AgentTurn): string;
  /**
   * What the CLI must see on top of PATH and the job's TMPDIR. The adapter decides HOME: a CLI that
   * finds its login there gets the worker's own, read in place and never copied into the job.
   */
  env(): Record<string, string>;
  reader(): AgentReader;
  /** Deletes what the CLI kept of a session run in `cwd`, once its job is dropped. */
  forget?(session: string, cwd: string): void;
  /** How the CLI works in a container, its credential left outside if it can be, or why it cannot. */
  contained?(): Contained | ContainedLogin | string;
}

export interface Contained {
  /** Base URL of the provider the worker uses the CLI with. */
  provider: string;
  /** What the provider knows the worker by. Never given to `inside`. */
  credential: string;
  /** The worker's variables that stay out of the container, by name: they may hold anything. */
  left: string[];
  inside(at: InsideContainer): AgentAdapter;
}

/** A login the CLI takes only to its own provider: no proxy can add it, so it goes into the container. */
export interface ContainedLogin {
  /** The variables that carry it, with their values: kept out of docker's arguments and of what the job sends back. */
  secrets: Record<string, string>;
  /** The file that carries it, for a CLI that keeps it in one and renews it. */
  file?: LoginFile;
  /** Where the CLI goes with it: reached by the job on top of the hosts it asks for. */
  hosts: string[];
  left: string[];
  /** Its `env()` leaves `secrets` out: the runner adds them. */
  inside(at: Pick<InsideContainer, 'home'>): AgentAdapter;
}

export interface LoginFile {
  /** Where the worker keeps it: a login made for this worker, since two programs that renew the same one end it for each other. */
  path: string;
  /** The variable that names its folder to the CLI, which keeps its sessions there too. */
  variable: string;
  /** What of its text must not come out with the work. */
  secrets(text: string): string[];
  /** Whether `after` is the login that `before` was, renewed. */
  renews(before: string, after: string): boolean;
}

export interface InsideContainer {
  home: string;
  /** Where the provider's base URL is, as seen from in there. */
  address: string;
  /** Given to the CLI as its key. */
  token: string;
}

/** The worker's variables that may go in, and the names of the rest, those in `known` aside. */
export function splitEnv(env: Record<string, string>, passes: RegExp, known: string[]): { env: Record<string, string>; left: string[] } {
  const entries = Object.entries(env);
  return {
    env: Object.fromEntries(entries.filter(([name]) => passes.test(name) && !known.includes(name))),
    left: entries.map(([name]) => name).filter((name) => !passes.test(name) && !known.includes(name)),
  };
}

export interface AgentReader {
  /** A piece of stdout; returns what to show in the heartbeat tail (may be ''). */
  stdout(text: string): string;
  /** A piece of stderr; returns what to show. */
  stderr(text: string): string;
  /** The session the CLI reported, to continue it in a follow-up. */
  readonly session: string | null;
  /** How the turn ended, from the exit code and everything read. */
  end(code: number): RunOutcome;
}
