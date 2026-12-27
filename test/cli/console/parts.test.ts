import { describe, expect, it } from 'vitest';
import { bee, BEE_WIDTH } from '../../../src/cli/console/bee.ts';
import { bare, compose, fitted, foot, listed, painted, part, rooms, spread, tailOf, widthOfLine, type Line } from '../../../src/cli/console/lines.ts';
import { ENTER, HeldTerminal, LEAVE } from '../../../src/cli/console/terminal.ts';
import { broken, clean, cut, fold, pad, printed, widthOf } from '../../../src/cli/console/text.ts';

describe('text on a terminal', () => {
  it('measures what a character takes: two columns for a wide one, none for a mark on another', () => {
    expect(widthOf('nectary')).toBe(7);
    expect(widthOf('蜂蜜')).toBe(4);
    expect(widthOf('e\u0301')).toBe(1);
    expect(widthOf('🐝!')).toBe(3);
    expect(widthOf('👩‍🔬')).toBe(2);
    expect(widthOf('⬢ ● ◌ ✓ ✕ ▸ │')).toBe(13);
  });

  it('cuts and pads to columns, and never through a wide character', () => {
    expect(cut('nectary', 7)).toBe('nectary');
    expect(cut('nectary', 4)).toBe('nec…');
    expect(cut('蜂蜜蜂蜜', 4)).toBe('蜂…');
    expect(cut('nectary', 0)).toBe('');
    expect(widthOf(pad('蜂', 5))).toBe(5);
  });

  it('takes out of a text all that a terminal would obey, and what was in it for the terminal alone', () => {
    expect(clean('\x1b]0;a title\x07ok')).toBe('ok');
    expect(clean('\x1b]52;c;c2VjcmV0\x1b\\ok')).toBe('ok');
    expect(clean('\x1b[2J\x1b[31mred\x1b[0m\x9b1mbold')).toBe('redbold');
    expect(clean('a\tb\nc\x07\x7f\u202e')).toBe('a b c');
    expect(clean('\x1bPq#0;2;0\x1b\\x\x1bc')).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  });

  it('reads what was printed line by line, a bar of progress as it was last', () => {
    expect(printed('one\r\n10%\r20%\r\n\n  two\n\n')).toEqual(['one', '20%', '', '  two']);
    expect(printed('')).toEqual([]);
  });

  it('folds between words, and breaks one that is too long without losing any of it', () => {
    expect(fold('one two three', 7)).toEqual(['one two', 'three']);
    expect(fold('abcdefghij k', 4)).toEqual(['abcd', 'efgh', 'ij k']);
    expect(broken('abcdefghij', 4).join('')).toBe('abcdefghij');
    expect(broken('蜂蜜蜂', 3)).toEqual(['蜂', '蜜', '蜂']);
  });
});

describe('the bee', () => {
  it('is five rows of one width in every depth, and keeps its stripes without colours', () => {
    for (const depth of ['true', 'basic', 'none'] as const) {
      expect(bee(depth)).toHaveLength(5);
      for (const row of bee(depth)) expect(widthOfLine(row)).toBe(BEE_WIDTH);
    }
    expect(bee('none').map(bare)[2]).toContain('░');
    expect(painted(bee('true')[3]!, 'true')).toContain('\x1b[38;2;255;79;216m▓▓▓');
  });
});

describe('the parts of a screen', () => {
  it('fits a line to a width, and says that something was cut', () => {
    const line: Line = [part('abc', 'bold'), part('def', 'dim')];
    expect(bare(fitted(line, 6))).toBe('abcdef');
    expect(bare(fitted(line, 5))).toBe('abcd…');
    expect(bare(fitted(line, 3))).toBe('ab…');
    expect(bare(spread([part('left')], [part('right')], 12))).toBe('left   right');
    expect(bare(spread([part('a long left')], [part('right')], 12))).toBe('a lon… right');
  });

  it('puts the side beside the middle from 100 columns on, below it when there are rows for both, else nowhere', () => {
    expect(rooms({ width: 120, height: 30 })).toEqual({ middle: { width: 77, height: 27 }, side: { width: 40, height: 27 }, below: false });
    expect(rooms({ width: 99, height: 30 })).toEqual({ middle: { width: 99, height: 17 }, side: { width: 99, height: 9 }, below: true });
    expect(rooms({ width: 99, height: 23 })).toMatchObject({ side: null });
  });

  it('is as high as the terminal and no wider, whatever its size, with the keys at its foot', () => {
    const wide = part('蜂 word '.repeat(60));
    const drawn = { head: [wide], counts: [[wide], [part('3')]], middle: Array.from({ length: 80 }, () => [wide]), side: Array.from({ length: 80 }, () => [wide]), said: [wide], keys: [['q', 'leave']] as Array<[string, string]> };
    for (const width of [1, 2, 10, 40, 80, 99, 100, 101, 200]) {
      for (const height of [1, 2, 3, 4, 10, 23, 24, 60]) {
        const lines = compose(drawn, { width, height });
        expect(lines, `${width}x${height}`).toHaveLength(height);
        for (const line of lines) expect(widthOfLine(line), `${width}x${height}`).toBeLessThanOrEqual(width);
        expect(bare(lines.at(-1)!)).toMatch(/^[q…]/);
      }
    }
  });

  it('names every key at any width there is room for them, in fewer words as it gets narrow', () => {
    const keys: Array<[string, string, string?]> = [['enter', 'what it prints', 'open'], ['q', 'leave']];
    expect(bare(foot(keys, 80))).toBe('enter what it prints · q leave');
    expect(bare(foot(keys, 25))).toBe('enter open · q leave');
    expect(bare(foot(keys, 12))).toBe('enter q');
  });

  it('moves a list so that the one picked is seen, and counts what is out of sight', () => {
    const blocks = Array.from({ length: 20 }, (_, at) => [[part(`job ${at}`)], [part(`  under ${at}`)]]);
    for (const height of [3, 4, 5, 9, 10]) {
      for (let picked = 0; picked < 20; picked += 1) {
        const shown = listed(blocks, picked, height).map(bare);
        expect(shown.length).toBeLessThanOrEqual(height);
        expect(shown, `${picked} in ${height}`).toContain(`job ${picked}`);
        const out = shown.flatMap((line) => /[↑↓] (\d+) more/.exec(line)?.[1] ?? []).reduce((sum, count) => sum + Number(count), 0);
        expect(out + shown.filter((line) => line.startsWith('job')).length).toBe(20);
      }
    }
    expect(listed(blocks, 0, 40)).toHaveLength(40);
  });

  it('shows the end of what was printed, or some lines before it, and goes no further than there is', () => {
    const lines = Array.from({ length: 10 }, (_, at) => [part(String(at))]);
    expect(tailOf(lines, 0, 3).shown.map(bare)).toEqual(['7', '8', '9']);
    expect(tailOf(lines, 2, 3).shown.map(bare)).toEqual(['5', '6', '7']);
    expect(tailOf(lines, 99, 3)).toMatchObject({ back: 7 });
  });
});

describe('the terminal', () => {
  it('is given back once, as it was, however many times it is asked for', () => {
    const wrote: string[] = [];
    const raw: boolean[] = [];
    const terminal = new HeldTerminal({ write: (text) => void wrote.push(text) }, { isRaw: false, setRawMode: (on) => void raw.push(on) });
    terminal.giveBack();
    expect(wrote).toEqual([]);
    terminal.take();
    terminal.take();
    terminal.giveBack();
    terminal.giveBack();
    expect(wrote).toEqual([ENTER, LEAVE]);
    expect(raw).toEqual([false]);
  });

  it('is given back though its keys cannot be: the terminal may be gone', () => {
    const wrote: string[] = [];
    const terminal = new HeldTerminal({ write: (text) => void wrote.push(text) }, { setRawMode: () => { throw new Error('EIO'); } });
    terminal.take();
    terminal.giveBack();
    expect(wrote).toEqual([ENTER, LEAVE]);
  });
});
