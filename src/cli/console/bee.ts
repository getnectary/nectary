// The bee, in characters that take one column each in any terminal. Its colours are those of `look.ts`, which are its own.

import type { Depth, Style } from '../look.ts';
import type { Line } from './lines.ts';

const HONEY = 'section';
const CYAN = 'run';
const PINK = 'wait';

export const BEE_WIDTH = 14;

/** `depth`: without colours its stripes are of another character, or it would have none. */
export function bee(depth: Depth): Line[] {
  const stripe = depth === 'none' ? '░' : '█';
  const rows: Array<Array<[string, Style?]>> = [
    [['  '], ['•', CYAN], ['   '], ['•', PINK], ['▗▄▖▗▄▖', CYAN], [' ']],
    [['   '], ['╲ ╱', HONEY], [' '], ['▝▓▘▝▓▘', CYAN], [' ']],
    [['  '], ['▟███▙▄', HONEY], [stripe, 'dark'], ['▄', HONEY], [stripe, 'dark'], ['▄▖', HONEY], [' ']],
    [['  '], ['█', HONEY], ['▓▓▓', PINK], ['██', HONEY], [stripe, 'dark'], ['█', HONEY], [stripe, 'dark'], ['██▸', HONEY]],
    [['  '], ['▜███▛▀', HONEY], [stripe, 'dark'], ['▀', HONEY], [stripe, 'dark'], ['▀▘', HONEY], [' ']],
  ];
  return rows.map((row) => row.map(([text, style]) => ({ text, ...(style === undefined ? {} : { style }) })));
}

/** The bee, with a few lines beside it. */
export function beeside(lines: Line[], depth: Depth): Line[] {
  const drawn = bee(depth);
  const top = Math.max(0, Math.floor((drawn.length - lines.length) / 2));
  return drawn.map((row, at) => [...row, { text: '  ' }, ...(lines[at - top] ?? [])]);
}
