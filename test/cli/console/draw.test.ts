// The screen through Ink itself, into streams that only look like a terminal.

import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { keyOf, showScreen, TICK_MS } from '../../../src/cli/console/draw.ts';
import { part } from '../../../src/cli/console/lines.ts';
import type { ConsoleScreen, Host } from '../../../src/cli/console/screen.ts';
import { ENTER, LEAVE } from '../../../src/cli/console/terminal.ts';
import { NectaryError } from '../../../src/protocol/index.ts';
import { VirtualClock } from '../../../src/testkit/index.ts';

function terminal() {
  let wrote = '';
  const raw: boolean[] = [];
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 60, rows: 10 });
  stdout.on('data', (data: Buffer) => (wrote += data.toString()));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: (on: boolean) => void raw.push(on), ref: () => undefined, unref: () => undefined });
  return { stdout, stdin, raw, wrote: () => wrote };
}

/** Every pending answer, and the events of streams, are taken before the next turn. */
const turns = async (count = 5): Promise<void> => {
  for (let at = 0; at < count; at += 1) await new Promise((resolve) => setImmediate(resolve));
};

class Tried implements ConsoleScreen {
  host: Host | null = null;
  keys: string[] = [];
  stops = 0;
  draws = 0;
  start(host: Host): void {
    this.host = host;
  }
  lines() {
    this.draws += 1;
    return [[part('hello', 'brand')], [], [part(`keys ${this.keys.join(',')}`)]];
  }
  key(key: string): void {
    this.keys.push(key);
    if (key === 'q') this.host?.end();
    this.host?.changed();
  }
  stop(): void {
    this.stops += 1;
  }
}

describe('a screen drawn by Ink', () => {
  it('draws the lines, takes the keys, and gives the terminal back as it was', async () => {
    const t = terminal();
    const clock = new VirtualClock();
    const screen = new Tried();
    // Each frame whole, to look for things in it.
    const shown = showScreen(screen, { clock, depth: 'basic', ...t, ink: { debug: true } });
    await turns();
    expect(t.wrote().startsWith(ENTER)).toBe(true);
    expect(t.wrote()).toContain('\x1b[1m\x1b[33mhello');
    t.stdin.write('x');
    await turns();
    t.stdin.write('\x1b[A');
    await turns();
    expect(screen.keys).toEqual(['x', 'up']);
    expect(t.wrote()).toContain('keys x,up');
    const before = screen.draws;
    clock.advance(TICK_MS);
    expect(screen.draws).toBe(before + 1);
    t.stdin.write('q');
    await shown;
    await turns();
    expect(t.wrote().endsWith(LEAVE)).toBe(true);
    expect(t.raw).toContain(true);
    expect(t.raw.at(-1)).toBe(false);
    expect(screen.stops).toBe(1);
    expect(clock.pending).toBe(0);
  });

  it('leaves at ctrl-c whatever the screen makes of keys', async () => {
    const t = terminal();
    const shown = showScreen(new Tried(), { clock: new VirtualClock(), depth: 'none', ...t });
    await turns();
    t.stdin.write('\x03');
    await shown;
    await turns();
    expect(t.wrote().endsWith(LEAVE)).toBe(true);
  });

  it.each(['the first draw', 'a later draw', 'a key', 'the start'])('gives the terminal back after an error in %s, and then throws it as a NectaryError', async (where) => {
    const t = terminal();
    const clock = new VirtualClock();
    const screen = new Tried();
    const broken = new Error('it broke');
    const boom = (): never => {
      throw broken;
    };
    if (where === 'the first draw') screen.lines = boom;
    if (where === 'a key') screen.key = boom;
    if (where === 'the start') screen.start = boom;
    const shown = showScreen(screen, { clock, depth: 'none', ...t }).then(() => null, (thrown: unknown) => thrown);
    await turns();
    if (where === 'a later draw') {
      screen.lines = boom;
      clock.advance(TICK_MS);
    }
    if (where === 'a key') t.stdin.write('x');
    const thrown = await shown;
    await turns();
    expect(thrown).toBeInstanceOf(NectaryError);
    expect(thrown).toMatchObject({ code: 'internal', message: 'it broke', cause: broken });
    expect(t.wrote().startsWith(ENTER)).toBe(true);
    expect(t.wrote().endsWith(LEAVE)).toBe(true);
    expect(t.wrote().split(LEAVE)).toHaveLength(2);
    expect(t.raw.at(-1)).toBe(false);
    expect(clock.pending).toBe(0);
  });

  it('gives it back to whatever else ends the process, and only once', async () => {
    const t = terminal();
    let leave: () => void = () => undefined;
    let unguarded = 0;
    const screen = new Tried();
    const shown = showScreen(screen, { clock: new VirtualClock(), depth: 'none', ...t, guard: (given) => ((leave = given), () => void (unguarded += 1)) });
    await turns();
    leave();
    await shown;
    await turns();
    expect(t.wrote().split(LEAVE)).toHaveLength(2);
    expect(unguarded).toBe(1);
  });

  it('takes a paste for no key at all', () => {
    expect(keyOf('s', {})).toBe('s');
    expect(keyOf('sy', {})).toBeNull();
    expect(keyOf('c', { ctrl: true })).toBe('ctrl-c');
    expect(keyOf('s', { ctrl: true })).toBeNull();
    expect(keyOf('y', { meta: true })).toBeNull();
    expect(keyOf('', { return: true })).toBe('enter');
    expect(keyOf('', { escape: true })).toBe('esc');
  });
});
