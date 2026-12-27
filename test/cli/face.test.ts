// The colours of the pages and those of the terminal are the same ones, and can be read.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PALETTE } from '../../src/cli/look.ts';

const css = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'cli', 'face.css'), 'utf8');
const both = (name: string): [light: string, dark: string] => {
  const [, light, dark] = new RegExp(`--${name}: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\)`).exec(css)!;
  return [light!, dark!];
};

function light(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((one) => (one <= 0.03928 ? one / 12.92 : ((one + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(one: string, other: string): number {
  const [low, high] = [light(one), light(other)].sort((a, b) => a - b) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

describe('one face', () => {
  it('has on the pages, in the dark, the colours of the terminal', () => {
    const names = { ink: 'ink', mute: 'soft', accent: 'accent', run: 'run', wait: 'wait', bad: 'bad', dark: 'line' } as const;
    for (const [colour, name] of Object.entries(names)) expect(both(name)[1], name).toBe(PALETTE[colour as keyof typeof PALETTE].toLowerCase());
  });

  it('keeps every text readable on what is under it, by day and by night', () => {
    for (const at of [0, 1] as const) {
      for (const text of ['ink', 'soft', 'accent', 'run', 'wait', 'bad']) for (const ground of ['ground', 'panel']) expect(contrast(both(text)[at], both(ground)[at]), `${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(both('wait')[at], both('wait-ground')[at])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(/--deep-ink: (#[0-9a-f]{6})/.exec(css)![1]!, both('deep')[at])).toBeGreaterThanOrEqual(4.5);
    }
  });
});
