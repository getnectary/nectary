// The live view of a start command: whole lines redrawn in place on the terminal's second screen,
// so the shell's own scrollback comes back as it was. Read-only: it takes no keys.
//
// The views are pure functions from what is known to lines; only this file knows about the
// terminal. When stdout is not one, there is no screen, and each event is a plain line.

import { duration, printable } from '../bridge/index.ts';
import type { Clock } from '../ports.ts';
import { depthOf, paintLine, type Depth, type Mark, type Style } from './look.ts';

export interface Line {
  text: string;
  style?: Style;
  /** Drawn in the margin of a row that starts with two spaces: how the thing on it is. */
  mark?: Mark;
}

export interface Size {
  width: number;
  height: number;
}

export interface Terminal {
  write(text: string): void;
  size(): Size;
}

export const REDRAW_EVERY_MS = 1_000;

/** Cut to the width, with an ellipsis; nothing in it can move the cursor. */
export function fit(text: string, width: number): string {
  const chars = [...printable(text).replace(/\t/g, '  ')];
  if (chars.length <= width) return chars.join('');
  return width < 1 ? '' : `${chars.slice(0, width - 1).join('')}…`;
}

/** At most `height` lines, each at most `width` wide; what does not fit is counted, not hidden. */
export function layout(lines: Line[], size: Size): Line[] {
  const height = Math.max(1, size.height);
  const shown = lines.length <= height ? lines : [...lines.slice(0, height - 1), { text: `… ${lines.length - height + 1} more lines`, style: 'dim' as const }];
  return shown.map((line) => ({ ...line, text: fit(line.text, size.width) }));
}

export class Screen {
  private readonly terminal: Terminal;
  private readonly clock: Clock;
  private readonly render: (size: Size) => Line[];
  private readonly depth: Depth;
  private cancel: (() => void) | null = null;

  constructor(terminal: Terminal, clock: Clock, render: (size: Size) => Line[], depth: Depth = 'basic') {
    this.depth = depth;
    this.terminal = terminal;
    this.clock = clock;
    this.render = render;
  }

  start(): void {
    // Second screen, cursor hidden, and no wrapping: a wide character at the edge is cut, not moved.
    this.terminal.write('\x1b[?1049h\x1b[?25l\x1b[?7l');
    const tick = (): void => {
      this.cancel = this.clock.after(REDRAW_EVERY_MS, tick);
      this.draw();
    };
    tick();
  }

  /** Gives the terminal back as it was. Safe to call twice. */
  stop(): void {
    if (this.cancel === null) return;
    this.cancel();
    this.cancel = null;
    this.terminal.write('\x1b[?7h\x1b[?25h\x1b[?1049l');
  }

  private draw(): void {
    const size = this.terminal.size();
    const body = layout(this.render(size), size)
      .map((line) => paintLine(line, this.depth))
      .join('\x1b[K\r\n');
    this.terminal.write(`\x1b[H${body}\x1b[K\x1b[J`);
  }
}

/** The last events, as lines: what a screen shows under the state, and what a log gets one by one. */
export class EventLog {
  private readonly lines: Array<{ at_ms: number; text: string }> = [];
  private readonly echo: ((line: string) => void) | null;
  private readonly keep: number;

  /** `echo` gets each line as it happens: for a command with no screen. */
  constructor(echo: ((line: string) => void) | null, keep = 50) {
    this.echo = echo;
    this.keep = keep;
  }

  add(at_ms: number, text: string): void {
    this.lines.push({ at_ms, text });
    if (this.lines.length > this.keep) this.lines.shift();
    this.echo?.(`${timeOfDay(at_ms)} ${printable(text)}`);
  }

  /** The last `count`, the newest first, as they happened. */
  last(count: number): Array<{ at_ms: number; text: string }> {
    return this.lines.slice(-Math.max(1, count)).reverse();
  }

  /** Newest first. */
  recent(nowMs: number, count: number): Line[] {
    return this.last(count).map(({ at_ms, text }) => ({ text: `  ${ago(nowMs - at_ms).padStart(8)}  ${text}` }));
  }
}

const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function timeOfDay(ms: number): string {
  return TIME.format(ms);
}

/** Whole seconds: a screen redrawn every second has no use for less. */
export function ago(ms: number): string {
  return duration(Math.max(0, Math.floor(ms / 1000)) * 1000).replace(/^0ms$/, '0s');
}

export function short(jobId: string): string {
  return jobId.slice(0, 8);
}

export interface Live {
  /** What the command says to its owner: on the screen when there is one, else as a line. */
  log: EventLog;
  live: boolean;
  /** Draws until `stop`. Without a terminal it does nothing. */
  show(render: (size: Size) => Line[]): void;
  stop(): void;
}

/** The screen when stdout is a terminal and `plain` was not asked for; else a line per event. */
export function openLive(clock: Clock, plain: boolean): Live {
  const live = process.stdout.isTTY === true && !plain;
  let screen: Screen | null = null;
  // A reader of the log that goes away must not take the node or the worker with it.
  process.stdout.on('error', () => undefined);
  const stop = (): void => screen?.stop();
  return {
    log: new EventLog(live ? null : (line) => void process.stdout.write(`${line}\n`)),
    live,
    show(render) {
      if (!live) return;
      const terminal: Terminal = {
        write: (text) => void process.stdout.write(text),
        size: () => ({ width: process.stdout.columns || 80, height: process.stdout.rows || 24 }),
      };
      screen = new Screen(terminal, clock, render, depthOf(process.env));
      // However the process ends, the terminal is given back.
      process.on('exit', stop);
      screen.start();
    },
    stop,
  };
}
