// A machine that runs a job does not go to sleep with it: while the worker has work, it asks the system to stay awake,
// and stops asking when the work is over. With what the system brings, and nothing installed.

import { spawn, type ChildProcess } from 'node:child_process';

/** Begins to keep the machine awake. What it gives back ends that; null when it could not begin, and then why was said. */
export type Hold = (say: (problem: string) => void) => (() => void) | null;

/**
 * What keeps this system awake, as a command that goes on for as long as `pid` lives and no longer: a worker that dies
 * leaves no machine awake for ever. Null where there is none to run.
 */
export function awakeCommand(platform: NodeJS.Platform, pid: number): string[] | null {
  // It ends by itself when that process does.
  if (platform === 'darwin') return ['caffeinate', '-i', '-w', String(pid)];
  if (platform === 'linux') {
    // The lock is held for as long as the command under it runs: one that only waits for the worker to go.
    return ['systemd-inhibit', '--what=sleep:idle', '--mode=block', '--who=nectary', '--why=a job is running', 'sh', '-c', 'while kill -0 "$0" 2>/dev/null; do sleep 5; done', String(pid)];
  }
  return null;
}

/** The hold of this machine. `run` is `spawn`, but in tests. */
export function systemHold(platform: NodeJS.Platform = process.platform, pid: number = process.pid, run: typeof spawn = spawn): Hold {
  return (say) => {
    const command = awakeCommand(platform, pid);
    if (command === null) {
      say(`this machine is not kept awake while a job runs: nectary does not know how to on ${platform}. Set it not to sleep, or the job stops with it`);
      return null;
    }
    let child: ChildProcess;
    let over = false;
    try {
      // A group of its own, so that what the command started goes with it.
      child = run(command[0]!, command.slice(1), { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    } catch (error) {
      say(`this machine is not kept awake while a job runs: ${command[0]} did not start: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    child.on('error', (error) => {
      if (!over) say(`this machine is not kept awake while a job runs: ${command[0]}: ${error.message}`);
      over = true;
    });
    // Why the system would not: that the session may not ask for it, say.
    let why = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      why = `${why}${chunk.toString('utf8')}`.slice(-300);
    });
    child.on('exit', (code) => {
      if (!over && code !== 0) say(`this machine is no longer kept awake while a job runs: ${command[0]} ended with ${code ?? 'a signal'}${why.trim() === '' ? '' : `: ${why.trim()}`}`);
      over = true;
    });
    // The worker does not wait for it to leave, nor for what it may still say.
    child.unref();
    (child.stderr as { unref?: () => void } | null)?.unref?.();
    return () => {
      if (over) return;
      over = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    };
  };
}

/**
 * Keeps the machine awake while there is work, and lets it sleep when there is none. Told each time that may have
 * changed; a hold that could not begin, or that the system ended, is not tried again for every job, only said once.
 */
export class Awake {
  private release: (() => void) | null = null;
  private failed = false;
  private readonly hold: Hold;
  private readonly say: (problem: string) => void;

  constructor(hold: Hold, say: (problem: string) => void) {
    this.hold = hold;
    // Whatever went wrong will go wrong for the next job too: it is said once, and the worker goes on without.
    this.say = (problem) => {
      this.failed = true;
      say(problem);
    };
  }

  get holding(): boolean {
    return this.release !== null;
  }

  /** `busy`: a job is running here, or its result is on its way. `wanted`: the owner did not say to let the machine sleep. */
  look(busy: boolean, wanted: boolean): void {
    if (busy && wanted) {
      if (this.release !== null || this.failed) return;
      this.release = this.hold(this.say);
      return;
    }
    this.release?.();
    this.release = null;
  }

  /** The worker stops. */
  stop(): void {
    this.look(false, false);
  }
}
