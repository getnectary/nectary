import { describe, expect, it } from 'vitest';
import { SeededRandom, VirtualClock } from '../../src/testkit/index.ts';

describe('VirtualClock', () => {
  it('fires timers in time order, and in setting order when they tie', () => {
    const clock = new VirtualClock(0);
    const fired: string[] = [];
    clock.after(20, () => fired.push('b'));
    clock.after(10, () => fired.push('a'));
    clock.after(20, () => fired.push('c'));
    clock.advance(20);
    expect(fired).toEqual(['a', 'b', 'c']);
    expect(clock.nowMs()).toBe(20);
  });

  it('shows each timer the time it was due at', () => {
    const clock = new VirtualClock(0);
    const seen: number[] = [];
    clock.after(10, () => seen.push(clock.nowMs()));
    clock.after(30, () => seen.push(clock.nowMs()));
    clock.advance(100);
    expect(seen).toEqual([10, 30]);
  });

  it('fires timers set by other timers within the same advance', () => {
    const clock = new VirtualClock(0);
    const fired: number[] = [];
    clock.after(10, () => clock.after(10, () => fired.push(clock.nowMs())));
    clock.advance(25);
    expect(fired).toEqual([20]);
  });

  it('does not fire a cancelled timer, nor one that is not due', () => {
    const clock = new VirtualClock(0);
    const fired: string[] = [];
    const cancel = clock.after(10, () => fired.push('cancelled'));
    clock.after(50, () => fired.push('later'));
    cancel();
    clock.advance(20);
    expect(fired).toEqual([]);
    expect(clock.pending).toBe(1);
  });

  it('can jump to the next timer', () => {
    const clock = new VirtualClock(0);
    clock.after(500, () => {});
    expect(clock.advanceToNext()).toBe(true);
    expect(clock.nowMs()).toBe(500);
    expect(clock.advanceToNext()).toBe(false);
  });
});

describe('SeededRandom', () => {
  it('repeats exactly for the same seed', () => {
    const a = new SeededRandom(42);
    const b = new SeededRandom(42);
    expect([...a.bytes(64)]).toEqual([...b.bytes(64)]);
    expect(a.float()).toBe(b.float());
  });

  it('differs between seeds', () => {
    expect([...new SeededRandom(1).bytes(16)]).not.toEqual([...new SeededRandom(2).bytes(16)]);
  });

  it('keeps float in [0, 1) and int in [0, max)', () => {
    const random = new SeededRandom(9);
    for (let i = 0; i < 2000; i++) {
      const float = random.float();
      expect(float >= 0 && float < 1).toBe(true);
      const int = random.int(7);
      expect(Number.isInteger(int) && int >= 0 && int < 7).toBe(true);
    }
  });
});
