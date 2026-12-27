// Text as a terminal measures it: how many columns it takes, cut to a width, and made safe to draw when somebody else
// wrote it.

import { oneLine, sayError } from '../../bridge/index.ts';
import { asNectaryError } from '../../protocol/index.ts';

/** Drawn over two columns, by every terminal that draws them. */
const WIDE = /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f1e6}-\u{1f1ff}\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1faff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\ufe0f/u;
/** Nothing in it takes a column of its own. */
const NO_WIDTH = /^[\p{Mark}\p{Cf}\p{Cc}]*$/u;
const PLAIN = /^[\x20-\x7e]*$/;

const LETTERS = new Intl.Segmenter('en', { granularity: 'grapheme' });
const lettersOf = (text: string): string[] => [...LETTERS.segment(text)].map(({ segment }) => segment);
const widthOfLetter = (letter: string): number => (NO_WIDTH.test(letter) ? 0 : WIDE.test(letter) ? 2 : 1);

/** The columns a line takes. */
export const widthOf = (text: string): number => (PLAIN.test(text) ? text.length : lettersOf(text).reduce((sum, letter) => sum + widthOfLetter(letter), 0));

/** At most `width` columns, with an ellipsis when something was left out. */
export function cut(text: string, width: number): string {
  if (widthOf(text) <= width) return text;
  if (width < 1) return '';
  let out = '';
  let left = width - 1;
  for (const letter of lettersOf(text)) {
    left -= widthOfLetter(letter);
    if (left < 0) break;
    out += letter;
  }
  return `${out}…`;
}

export const pad = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - widthOf(text)));

/** Strings a terminal takes as orders and shows nothing of (its title, a link, the clipboard): what is in them goes too. */
const ORDERS = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g;
const MOVES = /\x9b[0-?]*[ -/]*[@-~]?/g;

/** Another's text on one line, with nothing in it that a terminal would obey. */
export const clean = (text: string): string => oneLine(text.replace(ORDERS, '').replace(MOVES, '').replace(/\r/g, ' '));

/** In words for a person: the code beside them is for a program. What the node wrote is named as its own. */
export function why(thrown: unknown): string {
  const { message, code, node_said } = sayError(asNectaryError(thrown));
  return clean(node_said === undefined ? message : `the node says ${code}: ${node_said}`);
}

export const counted = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** The lines something printed. One that was written over, as a bar of progress is, is what it last said. */
export function printed(tail: string): string[] {
  const lines = tail.split('\n').map((line) => clean(line.split('\r').filter((part) => part !== '').at(-1) ?? ''));
  while (lines.at(-1)?.trim() === '') lines.pop();
  return lines;
}

/** Folded between words to lines of at most `width` columns; a word longer than that is broken. */
export function fold(text: string, width: number): string[] {
  const room = Math.max(1, width);
  const lines: string[] = [];
  let line = '';
  for (const word of clean(text).split(/ +/)) {
    if (word === '') continue;
    if (line !== '' && widthOf(line) + 1 + widthOf(word) <= room) {
      line += ` ${word}`;
      continue;
    }
    if (line !== '') lines.push(line);
    const pieces = broken(word, room);
    lines.push(...pieces.slice(0, -1));
    line = pieces.at(-1)!;
  }
  return line === '' ? lines : [...lines, line];
}

/** In pieces of at most `width` columns, with nothing added: put together again they are the text. */
export function broken(text: string, width: number): string[] {
  const pieces: string[] = [''];
  let used = 0;
  for (const letter of widthOf(text) <= width ? [text] : lettersOf(text)) {
    const wide = widthOf(letter);
    if (used > 0 && used + wide > width) {
      pieces.push('');
      used = 0;
    }
    pieces[pieces.length - 1] += letter;
    used += wide;
  }
  return pieces;
}
