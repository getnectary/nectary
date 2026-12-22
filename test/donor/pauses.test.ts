import { describe, expect, it } from 'vitest';
import { AdapterPauses } from '../../src/donor/index.ts';

const MIN = 60_000;

describe('adapter pauses', () => {
  it('backs a rate-limited CLI off 5, 10, 20, 40 minutes, then an hour at most', () => {
    const pauses = new AdapterPauses();
    const lengths: number[] = [];
    for (let strike = 0; strike < 6; strike += 1) {
      pauses.note('claude', 'provider_rate_limited', 0);
      lengths.push(pauses.active(0)[0]!.until_ms!);
    }
    expect(lengths).toEqual([5, 10, 20, 40, 60, 60].map((m) => m * MIN));
  });

  it('a run that reached the provider starts the backoff over', () => {
    const pauses = new AdapterPauses();
    pauses.note('claude', 'provider_rate_limited', 0);
    pauses.note('claude', 'provider_rate_limited', 0);
    pauses.reached('claude');
    pauses.note('claude', 'provider_rate_limited', 0);
    expect(pauses.active(0)).toEqual([{ adapter: 'claude', why: 'rate_limited', until_ms: 5 * MIN }]);
  });

  it('a pause ends at its time; not logged in never ends by itself', () => {
    const pauses = new AdapterPauses();
    pauses.note('claude', 'provider_rate_limited', 0);
    pauses.note('codex', 'cli_not_logged_in', 0);
    expect(pauses.active(5 * MIN - 1).map((pause) => pause.adapter)).toEqual(['claude', 'codex']);
    expect(pauses.active(5 * MIN)).toEqual([{ adapter: 'codex', why: 'not_logged_in', until_ms: null }]);
  });

  it('other reasons pause nothing', () => {
    const pauses = new AdapterPauses();
    for (const reason of ['agent_crashed', 'wall_time', undefined] as const) pauses.note('claude', reason, 0);
    expect(pauses.active(0)).toEqual([]);
  });
});
