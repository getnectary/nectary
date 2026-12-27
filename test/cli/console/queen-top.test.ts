import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DirJournal } from '../../../src/bridge/index.ts';
import { REFRESH_MS } from '../../../src/cli/console/queen-console.ts';
import { painted, widthOfLine } from '../../../src/cli/console/lines.ts';
import type { Held, QueenNow } from '../../../src/cli/console/queen-state.ts';
import { SLOW_MS } from '../../../src/cli/console/queen-state.ts';
import { journalOf, once } from '../../../src/cli/console/top.ts';
import type { Depth } from '../../../src/cli/look.ts';
import { NectaryError, toHex } from '../../../src/protocol/index.ts';
import { SeededRandom } from '../../../src/testkit/index.ts';
import { donorA, SUMMARISE, SUMMARY, world } from '../../bridge/world.ts';
import { busy, lineFor, queenWorld, sitting } from './queen-world.ts';

const WIDE = { width: 120, height: 36 };
const NARROW = { width: 80, height: 30 };

describe('nectary top in a pipe', () => {
  it('says once, in bare text and the same every time, the node, two workers and three jobs', async () => {
    const say = async (): Promise<string> => {
      const q = await busy();
      return (await q.during(once(q.source, q.clock, false), 0)).text;
    };
    const text = await say();
    expect(text).toBe(
      [
        'queen shop',
        'node https://node.example:7443: answers',
        'workers: 2',
        '  6404671298cf  busy',
        '    runs commands, fake',
        '    has 8 CPU, 16 GB, job setups its owner says yes to',
        '    busy with 6b5c8122',
        '  2ce3e43a2c53  busy',
        '    runs commands, fake',
        '    has 8 CPU, 16 GB, job setups its owner says yes to',
        '    busy with d1da21c5',
        'jobs that wait or run: 3',
        '  6b5c8122  running  46s  on 6404671298cf  Summarise notes.md into out/summary.md',
        '    Running on worker 6404671298cf for 46s, last output 28s ago.',
        '    step: running',
        '    last line: tests 20%',
        '  d1da21c5  running  30s  on 2ce3e43a2c53  Mend the parser',
        '    Running on worker 2ce3e43a2c53 for 30s, last output 28s ago.',
        '    step: running',
        '    last line: tests 20%',
        '  6102c880  queued  16s  Write the docs',
        '    Queued for 16s: worker 6404671298cf is busy with other work; worker 2ce3e43a2c53 is busy with other work.',
        'jobs that ended lately: 0',
        '',
      ].join('\n'),
    );
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(await say()).toBe(text);
  });

  it('gives a program the same as JSON', async () => {
    const q = await busy();
    const { text, ok } = await q.during(once(q.source, q.clock, true), 0);
    expect(ok).toBe(true);
    const now = JSON.parse(text) as QueenNow;
    expect(now.projects).toMatchObject([{ name: 'shop', answers: true, workers: [{ online: true, busy_with: [q.ids[0]] }, { busy_with: [q.ids[1]] }], open: [{ state: 'running', last_line: 'tests 20%' }, { state: 'running' }, { state: 'queued', reason: 'donors_busy' }], ended: [] }]);
  });

  it('says why when the node does not answer, when her service does not, and when she has no project', async () => {
    const q = await busy();
    q.link.reachable = false;
    expect((await q.during(once(q.source, q.clock, false), 0)).text).toMatch(/^queen shop\nnode https:\/\/node\.example:7443: does not answer: \S.*\n$/);
    q.source.list = [{ dir: '/x', name: 'x', error: 'its key \x1b[31mcannot be read' }];
    expect((await once(q.source, q.clock, false)).text).toBe('queen x\n  cannot be read: its key cannot be read\n');
    q.source.list = [];
    expect((await once(q.source, q.clock, false)).text).toContain('nectary connect <node>');
    q.source.down = new NectaryError('unavailable', 'the service of the queen has stopped');
    expect(await once(q.source, q.clock, false)).toEqual({ text: 'the service of the queen has stopped\n', ok: false });
  });
});

describe('the screen of the queen', () => {
  it('has on a wide terminal the head, the jobs, the side with the node, the workers and what waits, and the keys', async () => {
    const q = await busy();
    const s = sitting(q, WIDE);
    await s.settle();
    const rows = s.rows();
    expect(rows[0]).toMatch(/^⬢ nectary · queen · shop +✓ 2 workers online · ● 2 running · ◌ 1 waiting$/);
    const beside = (at: number): string => rows.map((row) => row.split(' │ ')[at] ?? '').join('\n');
    const side = rows.map((row) => row.slice(row.lastIndexOf('│') + 2)).join('\n');
    expect(side).toMatch(/NODE\n✓ node\.example:7443 answers\n\nWORKERS\n● 6404671298cf busy/);
    expect(side).toMatch(/WAITING\n◌ 16s 6102c880 Write the docs/);
    expect(beside(0)).toMatch(/▸ ● running {3}6b5c8122 {2}Summarise notes\.md.* 46s/);
    expect(s.text()).toContain('running │ tests 20%');
    expect(s.text()).toContain('Queued for 16s: worker 6404671298cf is busy');
    expect(s.text()).toContain('▓▓▓██░█░██▸');
    expect(s.foot()).toBe('↑↓ choose a job · enter what it prints · s stop it · i invite a worker · q leave');
  });

  it('has the side below on a narrow one and away on a short one, and what is wrong with the node all the same', async () => {
    const q = await busy();
    const low = sitting(q, NARROW);
    await low.settle();
    const rows = low.rows();
    const rule = rows.findIndex((row) => /^─{80}$/.test(row));
    expect(rows.findIndex((row) => row.startsWith('JOBS'))).toBeLessThan(rule);
    expect(rows[rule + 1]).toBe('NODE');
    const short = sitting(q, { width: 60, height: 16 });
    await short.settle();
    expect(short.text()).not.toContain('WORKERS');
    expect(short.rows()[0]).toMatch(/✓2 ●2 ◌1$/);
    expect(short.foot()).toBe('↑↓ job · enter open · s stop · i invite · q leave');
    q.link.reachable = false;
    await q.clock.advanceAsync(REFRESH_MS);
    expect(short.said()).toMatch(/^✕ node\.example:7443: .*answer/);
  });

  it.each(['true', 'basic', 'none'] as Depth[])('says the same words in every depth of colour (%s), wide and narrow, and fits', async (depth) => {
    const q = await busy();
    for (const size of [WIDE, NARROW, { width: 40, height: 12 }, { width: 200, height: 60 }]) {
      const s = sitting(q, size, depth);
      await s.settle();
      for (const key of ['', 'enter', 'esc', 's', 'n', 'i']) {
        if (key !== '') await s.press(key);
        const lines = s.screen.lines(size);
        expect(lines).toHaveLength(size.height);
        for (const line of lines) expect(widthOfLine(line)).toBeLessThanOrEqual(size.width);
        const drawn = lines.map((line) => painted(line, depth)).join('\n');
        const bareText = drawn.replace(/\x1b\[[\d;]*m/g, '');
        expect(bareText).toBe(s.text());
        expect(bareText).not.toContain('\x1b');
        if (depth === 'none') expect(drawn).toBe(bareText);
        if (depth === 'true') expect(drawn).toContain('\x1b[1;38;2;242;179;61m');
        if (depth === 'basic') expect(drawn).toMatch(/\x1b\[1;33m/);
        if (depth === 'basic') expect(drawn).not.toContain('38;2');
      }
    }
  });

  it('opens what a job prints, cleaned, with its state and its timeline, and goes back', async () => {
    const q = await busy();
    const s = sitting(q);
    await s.settle();
    await s.press('enter');
    const text = s.text();
    expect(text).toMatch(/● running 6b5c8122 {2}Summarise notes\.md/);
    expect(text).toContain('Running on worker 6404671298cf for 46s');
    expect(text).toMatch(/TIMELINE.*\n.*48s ago {2}◌ leased +claim.*\n.*46s ago {2}● running +started/);
    expect(text).toMatch(/PRINTED {2}its last 2 lines.*\ncompiling.*\ntests 20%/);
    expect(text).not.toContain('mine now');
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
    expect(s.foot()).toBe('↑↓ earlier and later lines · esc back · s stop it · i invite a worker · q leave');
    await s.press('esc');
    expect(s.text()).toContain('JOBS  3 that wait or run');
  });

  it('goes back through what was printed, and no further than there is', async () => {
    const chunk = Array.from({ length: 40 }, (_, at) => `line ${at}\n`).join('');
    const q = queenWorld({ script: { output: [{ at_ms: 1_000, chunk }], end: { kind: 'hang' } } });
    q.donor(donorA);
    await q.during(q.bridge.start({ run: SUMMARISE }), 40_000);
    const s = sitting(q, { width: 80, height: 20 });
    await s.settle();
    await s.press('enter');
    expect(s.text()).toContain('line 39');
    await s.press('page-up');
    expect(s.text()).not.toContain('line 39');
    expect(s.text()).toContain('10 lines further down');
    await s.press('home');
    expect(s.text()).toContain('line 0');
    await s.press('page-up', 'page-up', 'down');
    expect(s.text()).not.toMatch(/line 0\b/);
    await s.press('end');
    expect(s.text()).toContain('line 39');
  });

  it('chooses by job and not by place: the choice stays on it when the list moves', async () => {
    const q = await busy();
    const s = sitting(q);
    await s.settle();
    await s.press('down', 'down', 'down');
    const chosen = (): string => s.rows().find((row) => row.startsWith('▸'))!;
    expect(chosen()).toContain('Write the docs');
    await q.during(q.bridge.stop(q.ids[0]), 0);
    await q.clock.advanceAsync(REFRESH_MS);
    expect(chosen()).toContain('Write the docs');
    expect(s.text()).toContain('ENDED LATELY');
    await s.press('up', 'up', 'up');
    expect(chosen()).toContain('Mend the parser');
  });

  it('keeps itself up to date: a job that ends goes to those that ended, and the time goes on in between', async () => {
    const q = queenWorld({ script: SUMMARY });
    q.donor(donorA);
    await q.during(q.bridge.start({ run: SUMMARISE }), 20_000);
    const s = sitting(q);
    await s.settle();
    expect(s.text()).toMatch(/● running.* 18s/);
    q.clock.advance(1_000);
    expect(s.text()).toMatch(/● running.* 19s/);
    await q.clock.advanceAsync(60_000);
    expect(s.text()).toContain('none waits or runs');
    expect(s.text()).toMatch(/ENDED LATELY[^\n]*\n▸ ✓ done/);
    expect(s.foot()).not.toContain('stop');
  });

  it('names each job by its project when the queen has several, and shows one that cannot be read with why', async () => {
    const q = await busy();
    const other = queenWorld();
    await other.during(other.bridge.start({ run: { kind: 'command', argv: ['make', 'all'] } }), 0);
    q.source.list = [q.held, { ...other.held, dir: '/work/mill/.nectary', name: 'mill' }, { dir: '/gone', name: 'gone', error: 'no key' }];
    const s = sitting(q);
    await s.settle();
    expect(s.rows()[0]).toContain('queens · 3 on this machine');
    expect(s.text()).toMatch(/Summarise notes\.md.*shop · /);
    expect(s.text()).toMatch(/make all.*mill · /);
    expect(s.text()).toMatch(/✕ gone cannot be read/);
    const { text } = await q.during(once(q.source, q.clock, false), 0);
    expect(text).toMatch(/^queen shop\n[\s\S]*\nqueen mill\n[\s\S]*make all[\s\S]*\nqueen gone\n {2}cannot be read: no key\n$/);
  });

  it('says that the node does not answer, keeps what was known and says of when it is', async () => {
    const q = await busy();
    const s = sitting(q);
    await s.settle();
    q.link.reachable = false;
    await q.clock.advanceAsync(REFRESH_MS * 5);
    expect(s.text()).toMatch(/✕ node\.example:7443 no answer for 8s/);
    expect(s.text()).toContain('as of 10s ago');
    expect(s.rows()[0]).toContain('last known: ✓ 2 workers online');
    q.link.reachable = true;
    await q.clock.advanceAsync(REFRESH_MS);
    expect(s.text()).toContain('✓ node.example:7443 answers');
    expect(s.text()).not.toContain('last known');
  });

  it('says of a node that is slow that it has not answered yet, and keeps nobody else waiting', async () => {
    const q = await busy();
    const slow = queenWorld();
    const calls: Held['calls'] = { ...slow.held.calls, open: () => new Promise(() => undefined) };
    q.source.list = [{ ...slow.held, dir: '/slow', name: 'slow', node: 'https://slow.example', calls }, q.held];
    const s = sitting(q);
    await s.settle();
    expect(s.text()).toContain('◌ slow.example being asked');
    expect(s.text()).toContain('✓ node.example:7443 answers');
    await q.clock.advanceAsync(SLOW_MS + 1_000);
    expect(s.text()).toContain('✕ slow.example no answer for 6s');
    expect(s.text()).toMatch(/● running.*52s/);
  });

  it('says what there is to do for a queen with no project and for one with no worker', async () => {
    const q = queenWorld();
    const s = sitting(q);
    await s.settle();
    expect(s.text()).toContain('i makes the line that invites one');
    expect(s.foot()).toBe('i invite a worker · q leave');
    q.source.list = [];
    await q.clock.advanceAsync(REFRESH_MS);
    expect(s.text()).toContain('nectary connect <node>');
    expect(s.foot()).toBe('q leave');
  });
});

describe('stopping a job from the screen', () => {
  it('asks once, and any key but y leaves the job be', async () => {
    const q = await busy();
    const s = sitting(q);
    await s.settle();
    for (const key of ['n', 'esc', 'enter', 's', 'q']) {
      await s.press('s');
      expect(s.said()).toBe('Stop job 6b5c8122?  Summarise notes.md into out/summary.md');
      expect(s.foot()).toBe('y stops it · any other leaves it be');
      await s.press(key);
      expect(s.said()).toBe('job 6b5c8122 goes on');
    }
    expect(q.asked.stop).toBe(0);
    expect(s.ended).toEqual([]);
  });

  it('sent twice is one stop', async () => {
    const q = await busy();
    const s = sitting(q);
    await s.settle();
    // Twice before the first is answered.
    s.screen.key('s');
    s.screen.key('y');
    s.screen.key('s');
    s.screen.key('y');
    await s.settle();
    expect(q.asked.stop).toBe(1);
    await s.press('s', 'y');
    expect(q.asked.stop).toBe(1);
    expect((await q.bridge.status(q.ids[0])).state).toBe('cancelled');

    // Told to the queen twice all the same, as after an answer that was lost, the job is stopped once.
    expect(await q.reader.stop(q.held.dir, q.ids[0])).toBe('cancelled');
    expect(await q.reader.stop(q.held.dir, q.ids[0])).toBe('cancelled');
    expect((await q.bridge.status(q.ids[0])).timeline.filter(({ to, from }) => to === 'cancelled' && from !== 'cancelled')).toHaveLength(1);
  });

  it('leaves as it is one that ended by itself meanwhile', async () => {
    const q = queenWorld({ script: SUMMARY });
    q.donor(donorA);
    const { job_id } = await q.during(q.bridge.start({ run: SUMMARISE }), 20_000);
    const s = sitting(q);
    await s.settle();
    // The question is asked while it runs, and answered after it ended.
    s.screen.key('s');
    await q.clock.advanceAsync(60_000);
    await s.press('y');
    expect(s.said()).toBe(`job ${job_id.slice(0, 8)} is done: it had ended by itself`);
    expect((await q.bridge.status(job_id)).state).toBe('done');
  });

  it('that did not get through is said, and can be asked for again', async () => {
    const q = await busy();
    const { calls } = q.held;
    const s = sitting(q);
    await s.settle();
    const stop = calls.stop;
    calls.stop = async () => {
      throw new NectaryError('unavailable', 'nobody there');
    };
    await s.press('s', 'y');
    expect(s.said()).toBe('job 6b5c8122 was not stopped: nobody there');
    calls.stop = stop;
    await s.press('s', 'y');
    expect((await q.bridge.status(q.ids[0])).state).toBe('cancelled');
  });
});

describe('inviting a worker from the screen', () => {
  it('makes one line however often it is asked for, whole on the screen, and gives it on the way out', async () => {
    const q = await busy();
    const s = sitting(q);
    await s.settle();
    await s.press('i');
    const [request] = q.asked.invite;
    const code = lineFor(request!).code;
    const shown = s.rows().map((row) => (row.split(' │ ')[0] ?? '').trim()).join('');
    expect(shown).toContain(`nectary join ${code}`);
    expect(s.text()).toContain('good for 59m');
    expect(s.foot()).toBe('esc back · q leave');
    await s.press('esc', 'i');
    expect(q.asked.invite).toHaveLength(1);
    await s.press('q');
    expect(s.ended).toEqual([[]]);
    expect(s.screen.lent().map((line) => line.code)).toEqual([code]);
  });

  it('asks again with the same request when the answer was lost, so that there is no second invitation', async () => {
    const q = await busy();
    const { held } = q;
    const invite = held.invite;
    held.invite = async (request) => {
      await invite(request);
      throw new NectaryError('unavailable', 'the answer was lost');
    };
    const s = sitting(q);
    await s.settle();
    await s.press('i');
    expect(s.said()).toBe('no line for a worker: the answer was lost');
    held.invite = invite;
    await s.press('esc', 'i');
    expect(new Set(q.asked.invite).size).toBe(1);
    expect(q.asked.invite).toHaveLength(2);
    expect(s.text()).toContain('nectary join');
  });

  it('says who came by it, and makes another line the next time', async () => {
    const q = await busy();
    const s = sitting(q);
    await s.settle();
    await s.press('i', 'esc');
    q.joins('attic, donor 0123');
    await q.clock.advanceAsync(REFRESH_MS);
    expect(s.said()).toBe('new: attic, donor 0123');
    expect(s.screen.lent()).toEqual([]);
    await s.press('i');
    expect(new Set(q.asked.invite).size).toBe(2);
  });

  it('asks for which queen when there are several', async () => {
    const q = await busy();
    const other = queenWorld();
    q.source.list = [q.held, { ...other.held, dir: '/mill', name: 'mill' }];
    const s = sitting(q);
    await s.settle();
    await s.press('i');
    expect(s.text()).toContain('▸ shop');
    expect(q.asked.invite).toEqual([]);
    await s.press('down', 'enter');
    expect(s.text()).toContain('INVITE A WORKER  for mill');
    expect(other.asked.invite).toHaveLength(1);
  });
});

describe('the jobs of a project as its journal has them', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('are those started and not closed, the newest first; nothing is an answer too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nt-'));
    dirs.push(dir);
    const known = journalOf(dir);
    expect(known()).toEqual([]);
    mkdirSync(join(dir, 'journal'));
    // The project of the world, by the seed that its key is made from.
    writeFileSync(join(dir, 'project.key'), `${toHex(new SeededRandom(414).bytes(32))}\n`, { mode: 0o600 });
    const w = world({ journal: new DirJournal(join(dir, 'journal')) });
    const first = await w.during(w.bridge.start({ run: SUMMARISE }), 1_000);
    const second = await w.during(w.bridge.start({ run: { kind: 'command', argv: ['make'] } }), 1_000);
    expect(known().map(({ job_id }) => job_id)).toEqual([second.job_id, first.job_id]);
    expect(known()).toEqual(w.bridge.known());
    await w.during(w.bridge.stop(first.job_id), 0);
    await w.during(w.bridge.close(first.job_id), 0);
    expect(known().map(({ job_id }) => job_id)).toEqual([second.job_id]);
  });
});
