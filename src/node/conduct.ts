// How each key has behaved, for whoever runs the node: what was refused to it, what the node had to end,
// how its jobs came out, and which keys ask to come in and are not let in. Numbers and key ids only.
//
// In memory: a node started again counts from nothing, and says since when it counts.

import type { Clock } from '../ports.ts';
import type { KeyId } from '../protocol/index.ts';
import type { Admitted, Role } from './admission.ts';

/** Keys turned away that are kept: anyone can put one there. */
export const MAX_WAITING = 50;
/** One that has not asked for this long has given up. */
export const WAITING_MS = 3_600_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const SLICE_MS = 10_000;

export interface TurnedAway {
  key: KeyId;
  role: Role;
  first_ms: number;
  last_ms: number;
  times: number;
  /** When it was taken out, for one that was let in before. */
  taken_out_ms?: number;
  /** What it says it is called, and for a donor whom it says it is to work for: its own words, as it last said them. */
  called?: string;
  for?: string;
}

/** What a key that asks to be let in says of itself. Nothing of it is checked. */
export interface Asked {
  name?: string | undefined;
  for?: string | undefined;
}

export class Conduct {
  /** Since when it counts. */
  readonly since_ms: number;
  private readonly clock: Clock;
  /** Only keys that were let in have an entry, so there are as many as the operator let in. */
  private readonly counts = new Map<KeyId, Map<string, number>>();
  /** When each key that was let in last called, by role. */
  private readonly calledAt = new Map<string, number>();
  private readonly turnedAway = new Map<string, TurnedAway>();
  private inside = new Set<string>();
  private readonly takenOut = new Map<string, number>();
  /** Sessions refused, by slice of ten seconds, for the last hour. */
  private readonly slices = new Map<number, number>();
  private total = 0;

  constructor(clock: Clock) {
    this.clock = clock;
    this.since_ms = clock.nowMs();
  }

  /** One more `what` of a key that was let in. */
  count(key: KeyId, what: string): void {
    const counts = this.counts.get(key) ?? new Map<string, number>();
    counts.set(what, (counts.get(what) ?? 0) + 1);
    this.counts.set(key, counts);
  }

  /** A key that was let in called. */
  heard(key: KeyId, role: Role): void {
    this.calledAt.set(nameOf(role, key), this.clock.nowMs());
  }

  /** Null for one that did not call since it counts. */
  heardAt(key: KeyId, role: Role): number | null {
    return this.calledAt.get(nameOf(role, key)) ?? null;
  }

  of(key: KeyId): Record<string, number> {
    return Object.fromEntries(this.counts.get(key) ?? []);
  }

  /** A session was refused, for whatever reason. */
  refused(): void {
    const now = this.clock.nowMs();
    this.total += 1;
    const slice = Math.floor(now / SLICE_MS);
    this.slices.set(slice, (this.slices.get(slice) ?? 0) + 1);
    for (const old of this.slices.keys()) if (old <= slice - HOUR_MS / SLICE_MS) this.slices.delete(old);
  }

  /**
   * A session was refused to a key that is not let in. Nothing proves that who asked holds that key: letting
   * it in is safe all the same, for only its holder can open a session with it.
   */
  turnAway(key: KeyId, role: Role, asked: Asked = {}): void {
    const said = { ...(asked.name === undefined ? {} : { called: asked.name }), ...(asked.for === undefined ? {} : { for: asked.for }) };
    this.refused();
    const now = this.clock.nowMs();
    this.forgetOld(now);
    const name = nameOf(role, key);
    const known = this.turnedAway.get(name);
    if (known !== undefined) {
      this.turnedAway.set(name, { ...known, ...said, last_ms: now, times: known.times + 1 });
      return;
    }
    if (this.turnedAway.size >= MAX_WAITING) {
      // A donor that waits asks again and again; a flood of made-up keys asks once with each.
      const [least] = [...this.turnedAway].sort(([, a], [, b]) => a.times - b.times || a.last_ms - b.last_ms);
      this.turnedAway.delete(least![0]);
    }
    const taken_out_ms = this.takenOut.get(name);
    this.turnedAway.set(name, { key, role, first_ms: now, last_ms: now, times: 1, ...(taken_out_ms === undefined ? {} : { taken_out_ms }), ...said });
  }

  /** The last to ask first. */
  waiting(): TurnedAway[] {
    this.forgetOld(this.clock.nowMs());
    return [...this.turnedAway.values()].sort((a, b) => b.last_ms - a.last_ms);
  }

  strangers(): { minute: number; hour: number; total: number } {
    const now = Math.floor(this.clock.nowMs() / SLICE_MS);
    const last = (ms: number): number => [...this.slices].reduce((sum, [slice, count]) => (slice > now - ms / SLICE_MS ? sum + count : sum), 0);
    return { minute: last(MINUTE_MS), hour: last(HOUR_MS), total: this.total };
  }

  /** The keys let in from now on. */
  admitted({ projects, donors }: Admitted): void {
    const next = new Set([...projects.map((key) => nameOf('project', key)), ...donors.map((key) => nameOf('donor', key))]);
    for (const name of this.inside) if (!next.has(name)) this.takenOut.set(name, this.clock.nowMs());
    for (const name of this.calledAt.keys()) if (!next.has(name)) this.calledAt.delete(name);
    for (const name of next) {
      this.takenOut.delete(name);
      this.turnedAway.delete(name);
    }
    this.inside = next;
  }

  private forgetOld(now: number): void {
    for (const [name, { last_ms }] of this.turnedAway) if (now - last_ms > WAITING_MS) this.turnedAway.delete(name);
  }
}

function nameOf(role: Role, key: KeyId): string {
  return `${role} ${key}`;
}
