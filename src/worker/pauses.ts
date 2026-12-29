// An agent CLI that cannot reach its provider is left out of the worker's offer for a while, so the
// node stops handing it agent jobs that would only fail. Command work goes on meanwhile.
//
// Rate limited: out for a backoff that doubles with each limit in a row (5 min, 10, 20, 40, then
// 1 h at most); the next run that gets through resets it. Not logged in: out until the worker
// restarts, since only a person can log the CLI in again.
//
// A CLI may have several providers behind it: one that is out takes its own models with it, not the others'.

import type { SealedReason } from '../protocol/index.ts';

export type PauseWhy = 'rate_limited' | 'not_logged_in';

export interface Pause {
  adapter: string;
  why: PauseWhy;
  /** The models that are out, those of one provider. Missing: the policy names none, so the whole CLI is. */
  models?: string[];
  /** When the adapter is offered again; null: not before the worker restarts. */
  until_ms: number | null;
}

export const FIRST_BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;

export class AdapterPauses {
  /** By provider: its adapter and its models. */
  private readonly pauses = new Map<string, Pause>();
  /** Rate limits in a row per provider, for the doubling. */
  private readonly strikes = new Map<string, number>();

  /** What a run's failure reason means for the provider it went to: `models` are its own. Other reasons change nothing. */
  note(adapter: string, reason: SealedReason | undefined, nowMs: number, models?: string[]): void {
    const key = keyOf(adapter, models);
    const out = { adapter, ...(models === undefined ? {} : { models: [...models] }) };
    if (reason === 'cli_not_logged_in') {
      this.pauses.set(key, { ...out, why: 'not_logged_in', until_ms: null });
    } else if (reason === 'provider_rate_limited') {
      const strikes = (this.strikes.get(key) ?? 0) + 1;
      this.strikes.set(key, strikes);
      const backoff = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (strikes - 1));
      this.pauses.set(key, { ...out, why: 'rate_limited', until_ms: nowMs + backoff });
    }
  }

  /** A run that reached its provider: the next limit starts the backoff over. */
  reached(adapter: string, models?: string[]): void {
    this.strikes.delete(keyOf(adapter, models));
  }

  /** Pauses still in force at `nowMs`. */
  active(nowMs: number): Pause[] {
    return [...this.pauses.values()].filter((pause) => pause.until_ms === null || pause.until_ms > nowMs);
  }
}

function keyOf(adapter: string, models: string[] = []): string {
  return [adapter, ...models].join(' ');
}

/** What is out, by name: the CLI, and of one with models named, which. */
export function pausedName({ adapter, models }: Pick<Pause, 'adapter' | 'models'>): string {
  return models === undefined ? adapter : `${adapter} (${models.join(', ')})`;
}
