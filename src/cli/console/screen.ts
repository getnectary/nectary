// A screen, as the console runs it: it is asked for its lines and told of keys, and says when it changed or is over.
// It knows nothing of Ink nor of a terminal, so all it does is tried without either.

import type { Size } from '../screen.ts';
import type { Line } from './lines.ts';

/** A letter as it is typed, or one of these. */
export type Key = 'up' | 'down' | 'page-up' | 'page-down' | 'home' | 'end' | 'enter' | 'esc' | (string & {});

export interface Host {
  /** Something it shows is another. */
  changed(): void;
  /** It is over; with a fault, that is what ended it. */
  end(fault?: unknown): void;
}

export interface ConsoleScreen {
  start(host: Host): void;
  /** What there is to see now: no more rows than the terminal has, none wider. */
  lines(size: Size): Line[];
  key(key: Key): void;
  /** Leaves nothing going: no timer, no question whose answer would draw. */
  stop(): void;
}
