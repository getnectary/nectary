// An agent CLI that cannot reach its provider is left out of the donor's offer for a while, so the
// node stops handing it agent jobs that would only fail. Command work goes on meanwhile.
//
// Rate limited: out for a backoff that doubles with each limit in a row (5 min, 10, 20, 40, then
// 1 h at most); the next run that gets through resets it. Not logged in: out until the donor
// restarts, since only a person can log the CLI in again.

import type { SealedReason } from '../protocol/index.ts';

export type PauseWhy = 'rate_limited' | 'not_logged_in';

export interface Pause {
  adapter: string;
  why: PauseWhy;
  /** When the adapter is offered again; null: not before the donor restarts. */
  until_ms: number | null;
}

export const FIRST_BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;

export class AdapterPauses {
  private readonly pauses = new Map<string, Pause>();
  /** Rate limits in a row per adapter, for the doubling. */
  private readonly strikes = new Map<string, number>();

  /** What a run's failure reason means for its adapter. Other reasons change nothing. */
  note(adapter: string, reason: SealedReason | undefined, nowMs: number): void {
    if (reason === 'cli_not_logged_in') {
      this.pauses.set(adapter, { adapter, why: 'not_logged_in', until_ms: null });
    } else if (reason === 'provider_rate_limited') {
      const strikes = (this.strikes.get(adapter) ?? 0) + 1;
      this.strikes.set(adapter, strikes);
      const backoff = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (strikes - 1));
      this.pauses.set(adapter, { adapter, why: 'rate_limited', until_ms: nowMs + backoff });
    }
  }

  /** A run that reached its provider: the next limit starts the backoff over. */
  reached(adapter: string): void {
    this.strikes.delete(adapter);
  }

  /** Pauses still in force at `nowMs`, by adapter name. */
  active(nowMs: number): Pause[] {
    return [...this.pauses.values()].filter((pause) => pause.until_ms === null || pause.until_ms > nowMs);
  }
}
