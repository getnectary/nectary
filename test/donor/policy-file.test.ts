import { describe, expect, it } from 'vitest';
import { parsePolicy, PolicyFile } from '../../src/donor/index.ts';

const good = (slots: number, more: Record<string, unknown> = {}) =>
  JSON.stringify({ projects: {}, resources: { cpu: 1, memory_mb: 1 }, max_wall_s: 1, max_out_bytes: 1, slots, keep_idle_ms: 0, ...more });

function file(text: string) {
  const source = { text: text as string | Error };
  const said: string[] = [];
  const policy = new PolicyFile({
    name: 'policy.json',
    read: () => {
      if (source.text instanceof Error) throw source.text;
      return source.text;
    },
    parse: (raw) => parsePolicy(JSON.parse(raw)),
    say: (line) => said.push(line),
  });
  return { source, said, policy };
}

describe('policy file', () => {
  it('gives a changed policy once, and says it was reloaded', () => {
    const { source, said, policy } = file(good(1));
    expect(policy.poll()).toBeNull();
    source.text = good(2);
    expect(policy.poll()?.slots).toBe(2);
    expect(policy.poll()).toBeNull();
    expect(policy.current.slots).toBe(2);
    expect(said).toEqual(['policy.json: policy reloaded']);
  });

  it('keeps the last good policy while the file is wrong or missing, saying why once each, until it is fixed', () => {
    const { source, said, policy } = file(good(1));
    source.text = good(0);
    expect([policy.poll(), policy.poll()]).toEqual([null, null]);
    source.text = new Error('ENOENT');
    expect([policy.poll(), policy.poll()]).toEqual([null, null]);
    expect(policy.current.slots).toBe(1);
    source.text = good(3);
    expect(policy.poll()?.slots).toBe(3);
    expect(said).toHaveLength(3);
    expect(said[0]).toMatch(/invalid policy\.slots.*still using the previous policy/);
    expect(said[1]).toMatch(/ENOENT/);
    expect(said[2]).toMatch(/reloaded/);
  });

  it('says that the cache size waits for the next start', () => {
    const { source, said, policy } = file(good(1));
    source.text = good(1, { cache_bytes: 5 });
    policy.poll();
    expect(said[0]).toMatch(/cache_bytes changes at the next start/);
  });

  it('has no policy to go on with when the file is wrong at start', () => {
    expect(() => file('{')).toThrow();
  });
});
