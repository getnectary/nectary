import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { Awake, awakeCommand, parsePolicy, systemHold, type Hold } from '../../src/worker/index.ts';

/** A hold that counts: how many times it began, and how many of those are still held. */
function counted(): { hold: Hold; begun: number; held: number } {
  const seen = { begun: 0, held: 0, hold: (() => null) as Hold };
  seen.hold = () => {
    seen.begun += 1;
    seen.held += 1;
    return () => {
      seen.held -= 1;
    };
  };
  return seen;
}

/** `spawn` that starts nothing: what it was asked to run, and a child to make end as a test wants. */
function standIn(): { run: typeof spawn; calls: Array<{ command: string; args: string[]; detached: unknown }>; children: Array<EventEmitter & { pid: number; killed: string[]; stderr: EventEmitter }> } {
  const calls: Array<{ command: string; args: string[]; detached: unknown }> = [];
  const children: Array<EventEmitter & { pid: number; killed: string[]; stderr: EventEmitter }> = [];
  const run = ((command: string, args: string[], options: { detached?: boolean }) => {
    calls.push({ command, args, detached: options.detached });
    const stderr = new EventEmitter();
    // No such process: the group cannot be signalled, and the child itself is.
    const child = Object.assign(new EventEmitter(), { pid: 2 ** 30 + children.length, killed: [] as string[], stderr, unref: () => undefined, kill: (signal: string) => child.killed.push(signal) });
    children.push(child);
    return child;
  }) as unknown as typeof spawn;
  return { run, calls, children };
}

describe('a worker keeps its machine awake', () => {
  it('while a job runs and no longer, and once however many times it is told', () => {
    const seen = counted();
    const awake = new Awake(seen.hold, () => undefined);
    awake.look(false, true);
    expect(seen).toMatchObject({ begun: 0, held: 0 });
    awake.look(true, true);
    awake.look(true, true);
    expect(seen).toMatchObject({ begun: 1, held: 1 });
    expect(awake.holding).toBe(true);
    awake.look(false, true);
    awake.look(false, true);
    expect(seen).toMatchObject({ begun: 1, held: 0 });
    awake.look(true, true);
    expect(seen).toMatchObject({ begun: 2, held: 1 });
    awake.stop();
    expect(seen).toMatchObject({ begun: 2, held: 0 });
  });

  it('lets it sleep when its owner says so, at once if a job is already running', () => {
    const seen = counted();
    const awake = new Awake(seen.hold, () => undefined);
    awake.look(true, false);
    expect(seen.begun).toBe(0);
    awake.look(true, true);
    expect(seen.held).toBe(1);
    awake.look(true, false);
    expect(seen.held).toBe(0);
    expect(parsePolicy({ queens: {}, resources: { cpu: 1, memory_mb: 512 }, max_wall_s: 60, max_out_bytes: 1024, slots: 1, keep_idle_ms: 0, stay_awake: false }).stay_awake).toBe(false);
  });

  it('says once that it cannot, and goes on taking work', () => {
    const said: string[] = [];
    const awake = new Awake(systemHold('win32', 7), (problem) => said.push(problem));
    awake.look(true, true);
    awake.look(false, true);
    awake.look(true, true);
    expect(said).toEqual([expect.stringContaining('not kept awake while a job runs: nectary does not know how to on win32')]);
    expect(awake.holding).toBe(false);
  });

  it('says once that the system would not, when it says so after the hold began, and not again for the next job', () => {
    const { run, children } = standIn();
    const said: string[] = [];
    const awake = new Awake(systemHold('linux', 41, run), (problem) => said.push(problem));
    awake.look(true, true);
    children[0]!.stderr.emit('data', Buffer.from('Failed to inhibit: Access denied\n'));
    children[0]!.emit('exit', 1);
    awake.look(false, true);
    awake.look(true, true);
    awake.look(false, true);
    expect(children).toHaveLength(1);
    expect(said).toEqual([expect.stringContaining('systemd-inhibit ended with 1: Failed to inhibit: Access denied')]);
  });

  it('with what the system brings, for as long as the worker lives and not after', () => {
    expect(awakeCommand('darwin', 41)).toEqual(['caffeinate', '-i', '-w', '41']);
    const linux = awakeCommand('linux', 41)!;
    expect(linux.slice(0, 3)).toEqual(['systemd-inhibit', '--what=sleep:idle', '--mode=block']);
    // The lock lasts as long as the command under it, and that one ends when the worker is gone.
    expect(linux.slice(-4)).toEqual(['sh', '-c', 'while kill -0 "$0" 2>/dev/null; do sleep 5; done', '41']);
    expect(awakeCommand('win32', 41)).toBeNull();
  });

  it('starts that command apart, ends it when the work is over, and says when it ends by itself', () => {
    const { run, calls, children } = standIn();
    const said: string[] = [];
    const say = (problem: string): void => void said.push(problem);
    const release = systemHold('linux', 41, run)(say)!;
    expect(calls).toEqual([{ command: 'systemd-inhibit', args: awakeCommand('linux', 41)!.slice(1), detached: true }]);
    release();
    release();
    expect(children[0]!.killed).toEqual(['SIGTERM']);
    children[0]!.emit('exit', null);
    expect(said).toEqual([]);

    systemHold('linux', 41, run)(say);
    children[1]!.stderr.emit('data', Buffer.from('Failed to inhibit: Access denied\n'));
    children[1]!.emit('exit', 1);
    expect(said).toEqual([expect.stringContaining('no longer kept awake while a job runs: systemd-inhibit ended with 1: Failed to inhibit: Access denied')]);

    systemHold('darwin', 41, run)(say);
    children[2]!.emit('error', new Error('spawn caffeinate ENOENT'));
    expect(said[1]).toContain('caffeinate: spawn caffeinate ENOENT');
  });
});
