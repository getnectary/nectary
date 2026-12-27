import { afterEach, describe, expect, it } from 'vitest';
import { painted, widthOfLine } from '../../../src/cli/console/lines.ts';
import { REFRESH_MS } from '../../../src/cli/console/worker-console.ts';
import { SLOW_MS, type WorkerNow } from '../../../src/cli/console/worker-state.ts';
import { once } from '../../../src/cli/console/worker-top.ts';
import { markOf } from '../../../src/cli/approvals.ts';
import type { Depth } from '../../../src/cli/look.ts';
import { setupId } from '../../../src/node/index.ts';
import { fingerprint, NectaryError } from '../../../src/protocol/index.ts';
import { T0 } from '../../../src/testkit/index.ts';
import { busy, cleanUp, HOSTS, JOBS, laptop, other, SETUP, sitting, workerWorld } from './worker-world.ts';

afterEach(cleanUp);

const WIDE = { width: 120, height: 40 };
const NARROW = { width: 80, height: 30 };
const SHORT = { width: 60, height: 16 };
const IDLE = 'no worker runs on this machine: nectary worker start starts it';

describe('the worker in a pipe', () => {
  it('says once, in bare text and the same every time, two jobs that run and two that wait for a yes', async () => {
    const say = async (): Promise<string> => {
      const w = await busy();
      return (await once(w.source, w.clock, false, IDLE)).text;
    };
    const text = await say();
    expect(text).toBe(
      [
        'worker box (fb2921155b0b): runs for 1m 5s, process 4321',
        'node https://node.example:7443: answers',
        'lends: 3 jobs at once, 1 free',
        '  to each 4 CPU, 8 GB, 2h at most',
        '  agents: claude (opus, sonnet); codex',
        '  codex is paused: rate limited, back in 5m',
        '  any job may reach no host',
        '  in Docker, a job that names no image finds gcc 12, make',
        'works for: 2 queens',
        '  laptop (4839404fa12d)  commands and agents, in Docker or on this machine itself, as you',
        '    may also reach example.org',
        '    agents run only the commands listed in the policy',
        '  50cc2b700ffe  commands, in Docker',
        'jobs that wait for a yes: 2',
        '  cccccccc  of laptop (4839404fa12d)  asks to reach repo.example, files.example',
        '    nectary allow cccccccc --once: this job alone',
        '    nectary allow cccccccc --always: every job of laptop (4839404fa12d) from now on may reach repo.example, files.example',
        `  dddddddd  of 50cc2b700ffe  asks to run in the image gcc@sha256:${'c'.repeat(64)}, and have a setup of 3 line(s) run over its image, with the rights to install`,
        '    its setup, whole:',
        '    | apt-get update',
        '    |   apt-get install -y ninja',
        '    | # <U+202E>end<U+000D>rm -rf /',
        '    nectary allow dddddddd --once: this job alone',
        '    nectary allow dddddddd --always: every job of 50cc2b700ffe from now on may run in any public image she names, and have that setup run, and no other',
        'jobs here: 2',
        '  aaaaaaaa  running  1m 5s  command of laptop',
        '    last output 5s ago',
        '    | compiling',
        '    | tests 20%',
        '  bbbbbbbb  running  1m 5s  agent, follow-up 1 of 50cc2b700ffe',
        '    nothing printed yet',
        'lately:',
        '  1m ago  job bbbbbbbb (follow-up 1) started, for queen 50cc2b700ffe',
        '  1m 5s ago  job aaaaaaaa started, for laptop',
        '  1m 5s ago  connected to the node',
        '',
      ].join('\n'),
    );
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
    expect(await say()).toBe(text);
  });

  it('gives a program the same as JSON', async () => {
    const w = await busy();
    const { text, ok } = await once(w.source, w.clock, true, IDLE);
    expect(ok).toBe(true);
    expect(JSON.parse(text) as WorkerNow).toMatchObject({
      now_ms: T0 + 65_000,
      runs: true,
      worker: {
        node_answers: true,
        lends: { slots: 3, free: 1, agents: [{ name: 'claude', models: ['opus', 'sonnet'] }, { name: 'codex', models: [] }], paused: [{ what: 'codex' }] },
        asks: [{ job_id: JOBS[2], of: 'laptop', key: fingerprint(laptop.id), hosts: HOSTS.hosts }, { job_id: JOBS[3], setup: ['apt-get update', '  apt-get install -y ninja', '# <U+202E>end<U+000D>rm -rf /'] }],
        jobs: [{ job_id: JOBS[0], phase: 'running', lines: ['compiling', 'tests 20%'] }, { job_id: JOBS[1], lines: [] }],
      },
    });
  });

  it('says that none runs and how to start one, which is no fault, and why when it does not answer, which is one', async () => {
    const w = await busy();
    w.source.stopped = true;
    expect(await once(w.source, w.clock, false, IDLE)).toEqual({ text: `${IDLE}\n`, ok: true });
    expect(JSON.parse((await once(w.source, w.clock, true, IDLE)).text)).toEqual({ now_ms: T0 + 65_000, runs: false, worker: null });
    w.source.down = new NectaryError('unavailable', 'nobody \x1b[31mthere');
    expect(await once(w.source, w.clock, false, IDLE)).toEqual({ text: 'nobody there\n', ok: false });
  });
});

describe('the screen of the worker', () => {
  it('has on a wide terminal the head, what waits, what runs, what happened, the side with the node and what it lends, and the keys', async () => {
    const s = await sitting(await busy(), WIDE);
    const rows = s.rows();
    expect(rows[0]).toMatch(/^⬢ nectary · worker · box +● 2 running · ◌ 2 waiting for your yes · ✓ 1 free$/);
    const middle = rows.map((row) => (row.split(' │ ')[0] ?? '').trimEnd()).join('\n');
    const side = rows.map((row) => row.slice(row.lastIndexOf('│') + 2).trimEnd()).join('\n');
    expect(middle).toContain('▓▓▓██░█░██▸');
    expect(middle).toMatch(/WAITING FOR YOUR YES {2}2\n▸ ◌ waits cccccccc {2}of laptop \(4839404fa12d\)\n {5}reach repo\.example, files\.example\n {2}◌ waits dddddddd/);
    expect(s.text()).toMatch(/● running aaaaaaaa {2}command of laptop +1m 5s[^\n]*\n {5}last output 5s ago[^\n]*\n {5}│ compiling[^\n]*\n {5}│ tests 20%/);
    expect(middle).toMatch(/LATELY\n +1m ago {2}job bbbbbbbb \(follow-up 1\) started, for queen 50cc2b700ffe/);
    expect(side).toMatch(/NODE\n✓ node\.example:7443 answers\n\nLENDS\n✓ 3 jobs at once, 1 free\n {2}to each 4 CPU, 8 GB, 2h at most\n {2}claude \(opus, sonnet\)\n {2}codex\n {2}codex is paused/);
    expect(side).toMatch(/WORKS FOR {2}2 queens\n {2}laptop +4839404fa12d\n {2}commands and agents, in Docker or on/);
    expect(s.foot()).toBe('↑↓ choose a job · enter read what it asks · l all it lends · q leave');
  });

  it('has the side below on a narrow one and away on a short one, where l has all of it and what is wrong with the node is said', async () => {
    const w = await busy();
    const low = (await sitting(w, NARROW)).rows();
    const rule = low.findIndex((row) => /^─{80}$/.test(row));
    expect(low.findIndex((row) => row.startsWith('HERE NOW'))).toBeLessThan(rule);
    expect(low[rule + 1]).toBe('NODE');
    const s = await sitting(w, SHORT);
    expect(s.rows()[0]).toMatch(/●2 ◌2 ✓1$/);
    expect(s.text()).not.toContain('WORKS FOR');
    expect(s.foot()).toBe('↑↓ job · enter read · l lends · q leave');
    Object.assign(w.contact, { answers: false, since_ms: T0 + 60_000 });
    await w.clock.advanceAsync(REFRESH_MS);
    expect(s.said()).toBe('✕ node.example:7443: no answer for 7s');
    await s.press('l');
    expect(s.text()).toContain('LENDS');
    await s.press('end');
    expect(s.text()).toContain('connected to the node');
    // As many keys as went too far would do nothing on the way back.
    await s.press('down', 'down', 'up');
    expect(s.text()).toContain('↓ 1 more line');
    await s.press('esc');
    expect(s.text()).toContain('HERE NOW');
  });

  it.each(['true', 'basic', 'none'] as Depth[])('says the same words in every depth of colour (%s), wide and narrow, and fits', async (depth) => {
    const w = await busy();
    for (const size of [WIDE, NARROW, SHORT, { width: 40, height: 12 }, { width: 200, height: 60 }, { width: 5, height: 2 }]) {
      const s = await sitting(w, size, depth);
      for (const key of ['', 'enter', 'end', 'a', 'n', 'esc', 'l', 'esc', 'end', 'enter']) {
        if (key !== '') await s.press(key);
        const lines = s.screen.lines(size);
        expect(lines).toHaveLength(size.height);
        for (const line of lines) expect(widthOfLine(line)).toBeLessThanOrEqual(size.width);
        const drawn = lines.map((line) => painted(line, depth)).join('\n');
        const bareText = drawn.replace(/\x1b\[[\d;]*m/g, '');
        expect(bareText).toBe(s.text());
        expect(bareText).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]|mine now/);
        if (depth === 'none') expect(drawn).toBe(bareText);
        if (depth === 'true') expect(drawn).toContain('38;2;');
        if (depth === 'basic') expect(drawn).toMatch(/\x1b\[/);
        if (depth === 'basic') expect(drawn).not.toContain('38;2');
      }
    }
    expect(w.sent).toEqual([]);
  });

  it('opens what a job prints and goes back through it, no further than there is, and says when it is here no more', async () => {
    const w = await busy();
    w.asks.splice(0);
    await w.approvals.look();
    w.snapshot.jobs[0]!.tail = Array.from({ length: 40 }, (_, at) => `line ${at}\n`).join('');
    const s = await sitting(w, { width: 80, height: 20 });
    await s.press('enter');
    expect(s.text()).toMatch(/● running aaaaaaaa {2}command of laptop/);
    expect(s.text()).toContain('line 39');
    expect(s.foot()).toBe('↑↓ earlier and later lines · esc back · l all it lends · q leave');
    await s.press('page-up');
    expect(s.text()).toContain('10 lines further down');
    await s.press('home');
    expect(s.text()).toContain('line 0');
    await s.press('up', 'down');
    expect(s.text()).not.toMatch(/line 0\b/);
    w.snapshot.jobs.splice(0, 1);
    await w.clock.advanceAsync(REFRESH_MS);
    expect(s.text()).toContain('It is not here any more');
  });

  it('shows one that is kept with how it ended and until when, after those that run', async () => {
    const w = await busy();
    w.snapshot.jobs.unshift({ job_id: 'e'.repeat(32), project: laptop.id, kind: 'agent', phase: 'idle', seq: 0, since_ms: T0, output_at_ms: null, tail: 'old words', ended: 'failed', kept_until_ms: T0 + 1_865_000 });
    const s = await sitting(w, WIDE);
    expect(s.text()).toMatch(/● running bbbbbbbb[\s\S]*✕ failed, kept for a follow-up eeeeeeee {2}agent of laptop[\s\S]*dropped in 30m at most/);
    expect(s.text()).not.toContain('old words');
  });

  it('chooses by job and not by place', async () => {
    const w = await busy();
    const s = await sitting(w);
    await s.press('down', 'down');
    const chosen = (): string => s.rows().find((row) => row.startsWith('▸'))!;
    expect(chosen()).toContain('aaaaaaaa');
    w.asks.splice(0, 1);
    await w.approvals.look();
    await w.clock.advanceAsync(REFRESH_MS);
    expect(chosen()).toContain('aaaaaaaa');
  });

  it('says what it is at until it takes work', async () => {
    const w = workerWorld();
    w.view.doing = 'getting a small image to begin with';
    const s = await sitting(w);
    expect(s.text()).toContain('getting a small image to begin with');
    expect(s.text()).toContain('known once the worker is ready');
    w.begin();
    await w.clock.advanceAsync(REFRESH_MS);
    expect(s.text()).toContain('this machine works for 2 queens');
    expect(s.text()).toContain('HERE NOW  nothing runs');
  });

  it('keeps what was known when the worker stops, with of when it is, and goes on when it is back', async () => {
    const w = await busy();
    const s = await sitting(w);
    w.source.stopped = true;
    await w.clock.advanceAsync(REFRESH_MS * 2);
    expect(s.said()).toBe('✕ the worker of this machine has stopped: nectary worker start starts it again');
    expect(s.rows()[0]).toContain('last known: ● 2 running');
    expect(s.text()).toContain('as of 4s ago');
    expect(s.text()).toContain('· node.example:7443 not known now');
    w.source.stopped = false;
    await w.clock.advanceAsync(REFRESH_MS);
    expect(s.text()).not.toContain('last known');
    let answer = (): void => undefined;
    w.source.hold = new Promise((resolve) => (answer = resolve));
    await w.clock.advanceAsync(REFRESH_MS + SLOW_MS);
    expect(s.said()).toContain('has not answered yet');
    w.source.hold = null;
    answer();
    await s.settle();
    expect(s.said()).toBe('');
  });

  it('leaves with q, and only looks: nothing was sent and no question is left', async () => {
    const w = await busy();
    const s = await sitting(w);
    await s.press('q');
    expect(s.ended).toEqual([[]]);
    s.screen.stop();
    expect(w.clock.pending).toBe(0);
    expect(w.sent).toEqual([]);
  });
});

describe('a yes from the screen', () => {
  it('for once is that job alone, and sent twice it is one yes', async () => {
    const w = await busy();
    const s = await sitting(w);
    await s.press('enter');
    expect(s.text()).toMatch(/of laptop \(4839404fa12d\)[\s\S]*To reach[\s\S]*repo\.example[\s\S]*files\.example/);
    expect(s.foot()).toBe('o yes, once · a yes, always · ↑↓ read again · esc back · l all it lends · q leave');
    // Twice before the first is answered.
    s.screen.key('o');
    s.screen.key('o');
    expect(s.said()).toBe('yes was said to job cccccccc already');
    await s.settle();
    expect(w.sent).toEqual([{ job_id: JOBS[2], how: 'once' }]);
    expect(s.said()).toBe('job cccccccc may reach repo.example, files.example: that job alone');
    expect(s.text()).not.toContain('waits cccccccc');
    expect(w.policy().grants).toEqual({ [JOBS[2]]: { project: laptop.id, egress: HOSTS.hosts } });
    expect(w.policy().projects[laptop.id]!.egress).toEqual(['example.org']);

    // Told to the worker twice all the same, as after an answer that was lost.
    await w.source.allow({ job_id: JOBS[2], mark: markOf(HOSTS), how: 'once' });
    expect(w.changes()).toBe(1);
  });

  it('for always is asked again before, and sent twice it is one yes', async () => {
    const w = await busy();
    const s = await sitting(w);
    await s.press('down', 'enter');
    for (const key of ['n', 'esc', 'enter', 'a', 'o', 'q']) {
      await s.press('a');
      expect(s.said()).toMatch(/^Always, from now on\? {2}every job of 50cc2b700ffe: run in any public image she names, and have that setup run/);
      expect(s.foot()).toBe('y always, from now on · any other leaves it waiting');
      await s.press(key);
      expect(s.said()).toBe('nothing was let: the job goes on waiting');
    }
    expect(w.sent).toEqual([]);
    expect(s.ended).toEqual([]);
    for (const key of ['a', 'y', 'a', 'y']) s.screen.key(key);
    await s.settle();
    expect(w.sent).toEqual([{ job_id: JOBS[3], how: 'always' }]);
    expect(w.policy().projects[other.id]).toMatchObject({ images: 'any', setups: [setupId(SETUP.setup!)] });
    expect(w.policy().grants).toBeUndefined();
    expect(s.said()).toMatch(/^every job of 50cc2b700ffe may run in any public image/);

    await w.source.allow({ job_id: JOBS[3], mark: markOf(SETUP), how: 'always' });
    expect(w.changes()).toBe(1);
  });

  it('is not said from the list, nor before the end of what it asks was on the screen', async () => {
    const w = await busy();
    const setup = Array.from({ length: 60 }, (_, n) => `echo ${n} ${'x'.repeat(n === 30 ? 90 : 0)}`).join('\n');
    w.asks.splice(1, 1, { ...SETUP, setup });
    await w.approvals.look();
    const s = await sitting(w, { width: 60, height: 14 });
    await s.press('o', 'a', 'y');
    expect(w.sent).toEqual([]);
    await s.press('down', 'enter');
    let seen = s.rows();
    for (const key of ['o', 'a']) {
      await s.press(key);
      expect(s.said()).toBe('there is more of it below: read it to its end first');
    }
    expect(s.foot()).toBe('↑↓ read on · esc back · l lends · q leave');
    // A page is never more than there is room for: every line goes by.
    for (let at = 0; at < 12; at += 1) {
      await s.press('page-down');
      seen = [...seen, ...s.rows()];
    }
    for (let n = 0; n < 60; n += 1) expect(seen.some((row) => row.startsWith(`  echo ${n} `)), `line ${n}`).toBe(true);
    expect(seen.filter((row) => /^ {2}x+$/.test(row)).length).toBeGreaterThan(0);
    expect(w.sent).toEqual([]);
    await s.press('o');
    expect(w.sent).toEqual([{ job_id: JOBS[3], how: 'once' }]);
  });

  it('is for what was shown: not for what the job asks since, nor for the next job when it waits no more', async () => {
    const w = await busy();
    const s = await sitting(w);
    await s.press('enter');
    w.asks.splice(0, 1, { ...HOSTS, hosts: ['elsewhere.example'] });
    await w.approvals.look();
    // Before the screen has looked again: the worker refuses it.
    await s.press('o');
    expect(s.said()).toMatch(/^job cccccccc was not let: .*something else than what was shown/);
    await s.press('a');
    await w.clock.advanceAsync(REFRESH_MS);
    await s.press('y');
    expect(s.said()).toBe('that job asks for it no more: nothing was let');
    expect(s.text()).toContain('It waits for this yes no more');
    await s.press('o', 'a', 'y');
    expect(w.sent).toHaveLength(1);
    expect(w.changes()).toBe(0);
  });

  it('that did not get through is said, and can be said again', async () => {
    const w = await busy();
    const { allow } = w.source;
    const s = await sitting(w);
    await s.press('enter');
    w.source.allow = async (leave) => {
      await allow(leave);
      throw new NectaryError('unavailable', 'the answer was lost');
    };
    await s.press('o');
    expect(s.said()).toBe('whether job cccccccc was let is not known: the answer was lost');
    w.source.allow = allow;
    await s.press('o');
    expect(s.said()).toContain('that job alone');
    expect(w.changes()).toBe(1);
  });
});
