// What every screen of the console is made of: lines of parts, each with its style, and the places they go: a head of
// one row, a middle, a side, a row for what is asked or was answered, and a foot with the keys. All of it is worked out
// here, to the column; what draws it only puts it on the terminal.

import { MARKS, paint, type Depth, type Mark, type Style } from '../look.ts';
import type { Size } from '../screen.ts';
import { broken, clean, cut, fold, widthOf } from './text.ts';

export interface Part {
  text: string;
  style?: Style;
}
export type Line = Part[];

/** The one way that text gets on a screen: whoever wrote it, it is cleaned. */
export const part = (text: string, style?: Style): Part => ({ text: clean(text), ...(style === undefined ? {} : { style }) });

const MARK_STYLE: Record<Mark, Style> = { run: 'run', wait: 'wait', good: 'good', bad: 'bad', off: 'dim' };
export const marked = (mark: Mark): Part => ({ text: MARKS[mark], style: MARK_STYLE[mark] });
/** A mark never goes without its word. */
export const markedWord = (mark: Mark, word: string): Line => [marked(mark), part(` ${word}`, MARK_STYLE[mark])];

export const widthOfLine = (line: Line): number => line.reduce((sum, { text }) => sum + widthOf(text), 0);
export const bare = (line: Line): string => line.map(({ text }) => text).join('');
export const painted = (line: Line, depth: Depth): string => line.map(({ text, style }) => paint(text, style, depth)).join('');

/** At most `width` columns. */
export function fitted(line: Line, width: number): Line {
  if (widthOfLine(line) <= width) return line;
  const out: Line = [];
  let left = width;
  for (const one of line) {
    const wide = widthOf(one.text);
    if (wide >= left) {
      // Cut here even when it fits to the column: there is more after it, and that is to be seen.
      out.push({ ...one, text: cut(`${one.text} `, left) });
      break;
    }
    out.push(one);
    left -= wide;
  }
  return out;
}

/** Exactly `width` columns, `right` at its end; it is `left` that gives way. */
export function spread(left: Line, right: Line, width: number): Line {
  const end = fitted(right, width);
  const room = width - widthOfLine(end);
  const start = fitted(left, Math.max(0, room - (end.length === 0 ? 0 : 1)));
  return [...start, { text: ' '.repeat(Math.max(0, room - widthOfLine(start))) }, ...end];
}

/** A text folded to the width, each line after `margin` spaces. */
export const folded = (text: string, margin: number, width: number, style?: Style): Line[] =>
  fold(text, Math.max(1, width - margin)).map((line) => [{ text: ' '.repeat(margin) }, part(line, style)]);

/** Never cut and never folded between words: put together again it is what it was, to be pasted or to be judged. */
export const whole = (text: string, width: number, style?: Style): Line[] => broken(clean(text), Math.max(1, width - 2)).map((piece) => [part('  '), part(piece, style)]);

export const title = (text: string, more = ''): Line => [part(text, 'brand'), ...(more === '' ? [] : [part(`  ${more}`, 'dim')])];

// ---- places --------------------------------------------------------------------------------------

/** From this width on there is a side beside the middle; under it, it goes below, or away when the terminal is short. */
export const WIDE_COLUMNS = 100;
const SHORT_ROWS = 24;
/** The head, the row for what is said, and the foot. */
const FRAME_ROWS = 3;

export interface Rooms {
  middle: Size;
  side: Size | null;
  /** Whether the side is under the middle. */
  below: boolean;
}

export function rooms({ width, height }: Size): Rooms {
  const body = Math.max(0, height - FRAME_ROWS);
  if (width >= WIDE_COLUMNS) {
    const side = Math.floor(width / 3);
    return { middle: { width: width - side - 3, height: body }, side: { width: side, height: body }, below: false };
  }
  if (height < SHORT_ROWS) return { middle: { width, height: body }, side: null, below: false };
  const side = Math.floor(body / 3);
  return { middle: { width, height: body - side - 1 }, side: { width, height: side }, below: true };
}

/** A key, or some that go together, and what it does now: as said where there is room, and in a word where there is not. */
export type KeyWords = [keys: string, does: string, short?: string];

/** Every key is named at any width it can be: first what they do is said shorter, and then not at all. */
export function foot(keys: KeyWords[], width: number): Line {
  const as = (word: (key: KeyWords) => string, gap: string): Line =>
    keys.flatMap((key, at) => [...(at === 0 ? [] : [part(gap, 'dim')]), part(key[0], 'bold'), ...(word(key) === '' ? [] : [part(` ${word(key)}`, 'dim')])]);
  const ways = [as((key) => key[1], ' · '), as((key) => key[2] ?? key[1], ' · '), as(() => '', ' ')];
  return fitted(ways.find((line) => widthOfLine(line) <= width) ?? ways.at(-1)!, width);
}

export interface Drawn {
  /** On the left what this is, on the right the counts: the first of `counts` that leaves room for it. */
  head: Line;
  counts: Line[];
  middle: Line[];
  side: Line[];
  /** What is asked, or what came of the last key; empty: a free row. */
  said: Line;
  keys: KeyWords[];
}

/** The whole screen: as many rows as the terminal has, none wider than it. */
export function compose({ head, counts, middle, side, said, keys }: Drawn, size: Size): Line[] {
  const { width, height } = size;
  const room = rooms(size);
  const count = counts.find((one) => widthOfLine(head) + 2 + widthOfLine(one) <= width) ?? counts.at(-1) ?? [];
  const rows = (lines: Line[], { width: wide, height: high }: Size): Line[] => Array.from({ length: high }, (_, at) => fitted(lines[at] ?? [], wide));
  const middles = rows(middle, room.middle);
  const sides = room.side === null ? [] : rows(side, room.side);
  const body =
    room.side === null
      ? middles
      : room.below
        ? [...middles, [part('─'.repeat(width), 'dark')], ...sides]
        : middles.map((line, at) => [...spread(line, [], room.middle.width), part(' │ ', 'dark'), ...sides[at]!]);
  const top = spread(head, count, width);
  const bottom = foot(keys, width);
  // With no room for all, the keys are what whoever sits there needs first.
  if (height < FRAME_ROWS) return [top, bottom].slice(-Math.max(1, height));
  return [top, ...body, fitted(said, width), bottom];
}

/**
 * Blocks of lines, one under another, moved so that the one picked is seen whole when it can be; how many are out of
 * sight is said, above and below.
 */
export function listed(blocks: Line[][], picked: number, height: number): Line[] {
  const all = blocks.flat();
  if (all.length <= height) return all;
  if (height < 3) return (blocks[Math.max(0, picked)] ?? []).slice(0, Math.max(0, height));
  const at = Math.max(0, picked);
  let [from, to] = [at, at + 1];
  const used = (first: number, last: number): number => blocks.slice(first, last).reduce((sum, block) => sum + block.length, 0) + (first > 0 ? 1 : 0) + (last < blocks.length ? 1 : 0);
  for (;;) {
    if (from > 0 && used(from - 1, to) <= height && at - from <= to - at) from -= 1;
    else if (to < blocks.length && used(from, to + 1) <= height) to += 1;
    else if (from > 0 && used(from - 1, to) <= height) from -= 1;
    else break;
  }
  const above: Line[] = from === 0 ? [] : [[part(`  ↑ ${from} more`, 'dim')]];
  const below: Line[] = to === blocks.length ? [] : [[part(`  ↓ ${blocks.length - to} more`, 'dim')]];
  return [...above, ...blocks.slice(from, to).flat().slice(0, height - above.length - below.length), ...below];
}

/** The end of `lines`, or `back` lines before it. Answers how far back it can go too: what was asked for may be more. */
export function tailOf(lines: Line[], back: number, height: number): { shown: Line[]; back: number } {
  const most = Math.max(0, lines.length - height);
  const at = Math.min(Math.max(0, back), most);
  const end = lines.length - at;
  return { shown: lines.slice(Math.max(0, end - height), end), back: at };
}

/** `down` lines past the start of `lines`, and how many there are still under what is shown. Answers how far down it is. */
export function fromTop(lines: Line[], down: number, height: number): { shown: Line[]; down: number; under: number } {
  const most = Math.max(0, lines.length - height);
  const at = Math.min(Math.max(0, down), most);
  const shown = lines.slice(at, at + Math.max(0, height));
  return { shown, down: at, under: lines.length - at - shown.length };
}
