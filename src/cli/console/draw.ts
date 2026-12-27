// The only file that knows Ink: it draws the lines of a screen and reads the keys. Loaded when there is a terminal to
// draw on, so that no other command waits for it, nor needs it to be there.

import { Box, render, Text, useInput, type Instance, type Key as InkKey, type RenderOptions } from 'ink';
import { createElement as h, type ReactElement } from 'react';
import type { Clock } from '../../ports.ts';
import { asNectaryError, NectaryError } from '../../protocol/index.ts';
import type { Depth } from '../look.ts';
import type { Size } from '../screen.ts';
import { painted } from './lines.ts';
import type { ConsoleScreen, Key } from './screen.ts';
import { HeldTerminal, type Input } from './terminal.ts';

/** How long things have lasted is said to the second. */
export const TICK_MS = 1_000;

export interface Place {
  clock: Clock;
  depth: Depth;
  stdout: NodeJS.WritableStream & { columns?: number; rows?: number };
  stdin: NodeJS.ReadableStream & Input;
  /** Has the way out taken by whatever ends the process, too. Answers how to undo that. */
  guard?: (leave: () => void) => () => void;
  ink?: RenderOptions;
}

const NAMED: Array<[keyof InkKey, Key]> = [
  ['upArrow', 'up'],
  ['downArrow', 'down'],
  ['pageUp', 'page-up'],
  ['pageDown', 'page-down'],
  ['home', 'home'],
  ['end', 'end'],
  ['return', 'enter'],
  ['escape', 'esc'],
];

/** Null for what is no key of any screen. Text that was pasted is not typed: no letter in it may be taken for an order. */
export function keyOf(input: string, key: Partial<InkKey>): Key | null {
  const named = NAMED.find(([name]) => key[name] === true);
  if (named !== undefined) return named[1];
  if (key.ctrl === true) return input === 'c' ? 'ctrl-c' : null;
  return key.meta === true || [...input].length !== 1 ? null : input;
}

function Rows({ rows, onKey }: { rows: string[]; onKey: (key: Key) => void }): ReactElement {
  useInput((input, key) => {
    const read = keyOf(input, key);
    if (read !== null) onKey(read);
  });
  // An empty text takes no row at all, and all under it would move up.
  return h(Box, { flexDirection: 'column' }, ...rows.map((row, at) => h(Text, { key: at, wrap: 'truncate-end' }, row === '' ? ' ' : row)));
}

/** Shows `screen` until it says it is over. Throws the fault that ended it, once the terminal is as it was. */
export async function showScreen(screen: ConsoleScreen, { clock, depth, stdout, stdin, guard, ink = {} }: Place): Promise<void> {
  const terminal = new HeldTerminal(stdout, stdin);
  let instance: Instance | null = null;
  let untick: () => void = () => undefined;
  let over = false;
  let done: (fault: { thrown: unknown } | null) => void = () => undefined;
  const ended = new Promise<{ thrown: unknown } | null>((resolve) => (done = resolve));

  /** Ink first: what it writes on its way out belongs on the screen that goes away. */
  const leave = (): void => {
    over = true;
    untick();
    try {
      screen.stop();
    } finally {
      try {
        instance?.unmount();
      } finally {
        terminal.giveBack();
      }
    }
  };
  const end = (...fault: unknown[]): void => {
    over = true;
    done(fault.length === 0 || fault[0] === undefined ? null : { thrown: fault[0] });
  };
  const guarded = (act: () => void): void => {
    if (over) return;
    try {
      act();
    } catch (thrown) {
      end(thrown);
    }
  };
  const size = (): Size => ({ width: stdout.columns || 80, height: stdout.rows || 24 });
  const onKey = (key: Key): void => guarded(() => (key === 'ctrl-c' ? end() : screen.key(key)));
  const tree = (): ReactElement => h(Rows, { rows: screen.lines(size()).map((line) => painted(line, depth)), onKey });
  const draw = (): void => guarded(() => instance?.rerender(tree()));
  const tick = (): void => {
    untick = clock.after(TICK_MS, () => {
      draw();
      if (!over) tick();
    });
  };

  const unguard = guard?.(leave) ?? (() => undefined);
  let fault: { thrown: unknown } | null;
  try {
    terminal.take();
    screen.start({ changed: draw, end });
    // It is a terminal, or this would not be running: Ink would take a machine with CI in its environment for a log.
    instance = render(tree(), { stdout: stdout as NodeJS.WriteStream, stdin: stdin as NodeJS.ReadStream, exitOnCtrlC: false, patchConsole: true, interactive: true, ...ink });
    instance.waitUntilExit().then(() => end(), end);
    stdout.on('resize', draw);
    tick();
    fault = await ended;
  } catch (thrown) {
    fault = { thrown };
  } finally {
    stdout.off('resize', draw);
    try {
      leave();
    } finally {
      unguard();
    }
  }
  if (fault === null) return;
  const { thrown } = fault;
  if (thrown instanceof NectaryError) throw thrown;
  // The stack of the fault is what whoever mends it needs.
  throw Object.assign(asNectaryError(thrown), { cause: thrown });
}
