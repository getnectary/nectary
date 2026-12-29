import { describe, expect, it } from 'vitest';
import { workerEventText, workerLines, watchLink } from '../../src/cli/worker-view.ts';
import { logEvents, nodeLines, nodeOverview } from '../../src/cli/node-view.ts';
import { EventLog, fit, layout, Screen, type Line } from '../../src/cli/screen.ts';
import { NoReply, type WorkerSnapshot, type NodeLink } from '../../src/worker/index.ts';
import { DEFAULT_LEASE_MS } from '../../src/node/index.ts';
import { fingerprint } from '../../src/protocol/index.ts';
import { T0, VirtualClock } from '../../src/testkit/index.ts';
import { workerA, workerB, queen, SUMMARISE, world } from '../bridge/world.ts';

const text = (lines: Line[]): string => lines.map((line) => line.text).join('\n');
const JOB = 'ab'.repeat(16);

function snapshot(overrides: Partial<WorkerSnapshot> = {}): WorkerSnapshot {
  return {
    policy: {
      queens: { [queen.id]: { kinds: ['agent', 'command'], sandboxes: ['host'], agent_tools: ['Bash(make:*)'] } },
      adapters: ['claude'],
      images: [],
      resources: { cpu: 1, memory_mb: 1 },
      egress: [],
      max_wall_s: 1,
      max_out_bytes: 1,
      slots: 2,
      keep_idle_ms: 1,
    },
    free_slots: 1,
    paused: [],
    jobs: [],
    ...overrides,
  };
}

function workerScreen(given: WorkerSnapshot, size = { width: 100, height: 30 }, answers: boolean | null = true, log = new EventLog(null)): Line[] {
  return workerLines({ id: workerA.id, node: 'http://n', contact: { answers, since_ms: T0 }, snapshot: given, log, now_ms: T0 + 65_000 }, size);
}

const running = (tail: string): WorkerSnapshot['jobs'][number] => ({
  job_id: JOB, queen: queen.id, kind: 'agent', phase: 'running', seq: 0, since_ms: T0 + 5_000, output_at_ms: T0 + 60_000, tail,
});

describe('worker view', () => {
  it('shows the node, what each queen may run, and the running job with its last lines', () => {
    const shown = text(workerScreen(snapshot({ jobs: [running('one\ntwo\n')] })));
    expect(shown).toContain('node http://n: connected for 1m 5s');
    expect(shown).toContain('slots: 1 free of 2');
    expect(shown).toContain(`${fingerprint(queen.id)}  agent, command on host; agents may run: Bash(make:*)`);
    expect(shown).toContain(`abababab  agent for ${fingerprint(queen.id)}: running for 1m, last output 5s ago`);
    expect(shown).toMatch(/\| one\n.*\| two/);
  });

  it('says of a kept job how it ended and when its folder goes', () => {
    const idle = { ...running(''), phase: 'idle' as const, since_ms: T0 + 5_000, kept_until_ms: T0 + 1_805_000 };
    const [failed, done] = (['failed', 'done'] as const).map((ended) => workerScreen(snapshot({ jobs: [{ ...idle, ended }] })).find((line) => line.text.includes('abababab')));
    expect(failed).toMatchObject({ mark: 'bad', text: expect.stringMatching(/: failed, kept for a follow-up for 1m, dropped in 29m at most$/) });
    expect(done).toMatchObject({ mark: 'good', text: expect.stringMatching(/: done, kept for a follow-up for 1m/) });
  });

  it('says when the node does not answer and when an agent CLI is paused, and until when', () => {
    const paused = snapshot({ paused: [{ adapter: 'claude', why: 'rate_limited', until_ms: T0 + 125_000 }, { adapter: 'kimi', why: 'not_logged_in', until_ms: null }] });
    const shown = text(workerScreen(paused, undefined, false));
    expect(shown).toContain('no answer for 1m 5s');
    expect(shown).toContain('claude paused: rate limited, back in 1m');
    expect(shown).toContain('kimi paused: not logged in');
    const some = snapshot({ paused: [{ adapter: 'claude', models: ['deepseek-pro', 'deepseek-flash'], why: 'rate_limited', until_ms: T0 + 125_000 }] });
    expect(text(workerScreen(some, undefined, false))).toContain('claude (deepseek-pro, deepseek-flash) paused: rate limited, back in 1m');
  });

  it('fits a narrow and short terminal, still showing the end of the output', () => {
    const size = { width: 40, height: 20 };
    const tail = Array.from({ length: 50 }, (_, line) => `line ${line} ${'x'.repeat(100)}`).join('\n');
    const lines = layout(workerScreen(snapshot({ jobs: [running(tail)] }), size), size);
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(Math.max(...lines.map((line) => [...line.text].length))).toBeLessThanOrEqual(40);
    expect(text(lines)).toContain('| line 49');
    expect(text(lines)).toContain('Lately');
  });

  it('words each event', () => {
    const about = { at_ms: T0, job_id: JOB, queen: queen.id };
    expect(workerEventText({ ...about, kind: 'started', seq: 0 })).toBe(`job abababab started, for queen ${fingerprint(queen.id)}`);
    expect(workerEventText({ ...about, kind: 'ended', seq: 1, status: 'failed', reason: 'agent_crashed', ran_ms: 2_500 })).toMatch(/follow-up 1\) failed in 2s: the agent crashed/);
    expect(workerEventText({ ...about, kind: 'refused', reason: 'policy_kind' })).toMatch(/refused: the worker does not run/);
  });
});

describe('the link the worker watches', () => {
  it('says once that the node stopped answering and once that it is back; an error it answers with is an answer', async () => {
    const said: string[] = [];
    const clock = new VirtualClock(T0);
    let fails: Error | null = null;
    const inner = { heartbeat: async () => { if (fails !== null) throw fails; return { deadline_ms: 0, deliveries: [] }; } } as unknown as NodeLink;
    const { link, contact } = watchLink(inner, clock, new EventLog((line) => said.push(line.slice(9))));
    const beat = () => link.heartbeat('l', { counter: 1, progress: { phase: 'running' } }).catch(() => undefined);
    await beat();
    fails = new NoReply();
    await beat();
    await beat();
    expect(contact.answers).toBe(false);
    fails = new Error('lease_expired');
    await beat();
    expect(said).toEqual(['connected to the node', expect.stringContaining('does not answer'), 'the node answers again']);
  });

  it('does not take a claim the worker itself hung up on for a node that does not answer', async () => {
    const said: string[] = [];
    const passed: unknown[] = [];
    const inner = { claim: async (...args: unknown[]) => { passed.push(...args); throw new NoReply(); } } as unknown as NodeLink;
    const { link, contact } = watchLink(inner, new VirtualClock(T0), new EventLog((line) => said.push(line)));
    const cut = new AbortController();
    cut.abort();
    await expect(link.claim('c', {} as never, 25_000, cut.signal)).rejects.toBeInstanceOf(NoReply);
    expect([contact.answers, said]).toEqual([null, []]);
    expect(passed).toEqual(['c', {}, 25_000, cut.signal]);
    await expect(link.claim('c', {} as never, 25_000, new AbortController().signal)).rejects.toBeInstanceOf(NoReply);
    expect(contact.answers).toBe(false);
  });
});

describe('node view', () => {
  it('shows workers, open jobs in plain words and the last events, and nothing a job says or prints', async () => {
    const w = world();
    const log = new EventLog(null);
    logEvents(w.store, log);
    w.worker(workerA);
    await w.bridge.start({ run: SUMMARISE });
    await w.bridge.start({ run: { ...SUMMARISE, adapters: ['other'] } as typeof SUMMARISE });
    await w.clock.advanceAsync(45_000);
    const screen = () =>
      text(nodeLines({ url: 'http://n', overview: nodeOverview(w.node, w.store, [workerA.id, workerB.id]), log, now_ms: w.clock.nowMs(), online_ms: DEFAULT_LEASE_MS }, 40));
    const shown = screen();
    expect(shown).toMatch(new RegExp(`${fingerprint(workerA.id)}  online, .* 0 free slot.*on [0-9a-f]{8}`));
    expect(shown).toContain(`${fingerprint(workerB.id)}  never seen`);
    expect(shown).toContain('Running on worker');
    expect(shown).toContain('has none of the agent CLIs');
    expect(shown).toMatch(/queued -> leased/);
    expect(shown).not.toMatch(/Summarise|reading notes|summary\.md/);
    await w.clock.advanceAsync(60_000);
    expect(screen()).toContain('ended: 1 done');
  });

  it('leaves out of the log what was in the store before it started', async () => {
    const w = world();
    await w.bridge.start({ run: SUMMARISE });
    const said: string[] = [];
    logEvents(w.store, new EventLog((line) => said.push(line)));
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    expect(said).toEqual([expect.stringMatching(new RegExp(`^\\d\\d:\\d\\d:\\d\\d job ${job_id.slice(0, 8)} of \\w+ submitted$`))]);
  });
});

describe('screen', () => {
  it('cuts lines to the width and counts the lines that do not fit', () => {
    expect(fit('abcdef', 4)).toBe('abc…');
    expect(fit('ab\x1b[2Jcd\x07', 10)).toBe('abcd');
    expect(layout([{ text: 'a' }, { text: 'b' }, { text: 'c' }], { width: 20, height: 2 }).map((line) => line.text)).toEqual(['a', '… 2 more lines']);
  });

  it('redraws every second and gives the terminal back once when stopped', () => {
    const clock = new VirtualClock(T0);
    let written = '';
    let draws = 0;
    const screen = new Screen({ write: (chunk) => (written += chunk), size: () => ({ width: 10, height: 5 }) }, clock, () => [{ text: `draw ${++draws}`, style: 'title' }]);
    screen.start();
    clock.advance(2_000);
    expect(draws).toBe(3);
    screen.stop();
    screen.stop();
    clock.advance(5_000);
    expect(draws).toBe(3);
    expect(written.split('\x1b[?1049h')).toHaveLength(2);
    expect(written.split('\x1b[?1049l')).toHaveLength(2);
    expect(written.endsWith('\x1b[?1049l')).toBe(true);
  });
});
