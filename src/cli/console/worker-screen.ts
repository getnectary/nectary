// The worker's screen, as pure functions from what is known to lines: in colours, for a terminal, and the same things
// once in bare text, for whatever reads a pipe.

import type { Depth, Mark } from '../look.ts';
import { ago, short, type Size } from '../screen.ts';
import { BEE_WIDTH, beeside } from './bee.ts';
import { compose, folded, fromTop, listed, marked, markedWord, part, rooms, spread, tailOf, title, whole, type Line } from './lines.ts';
import { counted } from './text.ts';
import { keysOf, openAsk, openJob, pickedAt, rowsOf, type Ui } from './worker-keys.ts';
import type { AskRow, JobRow, Lends, QueenRow, WorkerNow, WorkerRow } from './worker-state.ts';

export interface Shown {
  ui: Ui;
  now: WorkerNow;
  /** The end of all that the open one asks has been on the screen. */
  whole: boolean;
}

/** Under the mark, the state and the id. */
const UNDER = 5;
const MIN_BESIDE_BEE = 30;
/** Of what a job printed, on the screen of them all. */
const MOST_LINES = 6;
/** A gap, the title and some lines of what happened lately: kept free before a job gets more than one line. */
const LATELY_ROWS = 5;
/** Under this, a line that is to be read whole would be cut at the edge. */
const MIN_READ_WIDTH = 4;

const PHASES: Record<JobRow['phase'], { mark: Mark; word: string }> = {
  running: { mark: 'run', word: 'running' },
  waiting: { mark: 'wait', word: 'waiting to start' },
  sending: { mark: 'run', word: 'sending its result' },
  idle: { mark: 'good', word: 'done, kept for a follow-up' },
};

function phaseOf(job: JobRow): { mark: Mark; word: string } {
  const failed = job.phase === 'idle' && (job.ended ?? 'done') !== 'done';
  return failed ? { mark: 'bad', word: `${job.ended}, kept for a follow-up` } : PHASES[job.phase];
}

const list = (words: string[]): string => words.join(', ');
const reach = (egress: 'any' | string[]): string => (egress === 'any' ? 'any host' : egress.length === 0 ? 'no host' : list(egress));
/** The name is what the node calls her, and the key is what this machine works for. */
const whose = ({ of, key }: AskRow): string => (of === key ? key : `${of} (${key})`);
const quiet = (job: JobRow, nowMs: number): string => (job.phase === 'running' ? (job.output_at_ms === null ? 'nothing printed yet' : `last output ${ago(nowMs - job.output_at_ms)} ago`) : '');
const goes = (job: JobRow, nowMs: number): string => (job.kept_until_ms === undefined ? '' : `dropped in ${ago(job.kept_until_ms - nowMs)} at most, or once its queen closes it`);
const kindOf = (job: JobRow): string => `${job.kind}${job.seq === 0 ? '' : `, follow-up ${job.seq}`}`;

// ---- what is known of it -------------------------------------------------------------------------

function nodeWords(worker: WorkerRow, now: WorkerNow): { mark: Mark; word: string } {
  if (now.problem !== undefined) return { mark: 'off', word: 'not known now' };
  if (!worker.ready) return { mark: 'wait', word: 'not asked yet' };
  if (worker.node_answers === null) return worker.partly === undefined ? { mark: 'wait', word: 'being asked' } : { mark: 'off', word: 'not known' };
  const since = ago(now.now_ms - (worker.node_since_ms ?? now.now_ms));
  return worker.node_answers ? { mark: 'good', word: 'answers' } : { mark: 'bad', word: `no answer for ${since}` };
}

const NO_ANSWER = 'what runs goes on, and it is tried again';

function lendWords(lends: Lends, nowMs: number): { slots: string; each: string; agents: string[]; paused: string[]; reach: string; image: string | null } {
  return {
    slots: `${counted(lends.slots, 'job')} at once${lends.free === null ? '' : `, ${lends.free === 0 ? 'none' : lends.free} free`}`,
    each: list([`${lends.cpu} CPU`, `${Math.round(lends.memory_mb / 102.4) / 10} GB`, ...lends.gpus, `${ago(lends.max_wall_s * 1000)} at most`]),
    agents: lends.agents.map(({ name, models }) => (models.length === 0 ? name : `${name} (${list(models)})`)),
    paused: lends.paused.map(({ what, until_ms }) => (until_ms === null ? `${what} is paused: not logged in. Log it in, then nectary worker stop and start` : `${what} is paused: rate limited, back in ${ago(until_ms - nowMs)}`)),
    reach: `any job may reach ${reach(lends.egress)}`,
    image: lends.image === null ? null : `in Docker, a job that names no image finds ${lends.image}`,
  };
}

const PLACES: Record<string, string> = { docker: 'in Docker', host: 'on this machine itself, as you' };
const KINDS: Record<string, string> = { agent: 'agents', command: 'commands' };

/** What a queen is given: what runs and where, and then what goes beyond what any job gets. */
function queenWords(queen: QueenRow): { runs: string; more: string[] } {
  return {
    runs: `${queen.kinds.map((kind) => KINDS[kind] ?? kind).join(' and ')}, ${queen.sandboxes.map((name) => PLACES[name] ?? name).join(' or ')}`,
    more: [
      ...(queen.egress === 'any' || queen.egress.length > 0 ? [`may also reach ${reach(queen.egress)}`] : []),
      ...(queen.any_image ? ['may name any public image'] : []),
      ...(queen.docker ? ['may have a Docker of their own, which is this machine in their hands'] : []),
      ...(queen.setups === 'any' ? ['may have any setup run'] : queen.setups > 0 ? [`may have ${counted(queen.setups, 'setup')} run that you said yes to`] : []),
      ...(queen.kinds.includes('agent') ? [queen.any_command ? 'agents run any command they want' : 'agents run only the commands listed in the policy'] : []),
    ],
  };
}

function runningOf(worker: WorkerRow): number {
  return worker.partly === undefined ? worker.jobs.filter(({ phase }) => phase === 'running').length : worker.running;
}

function headOf(now: WorkerNow): { head: Line; counts: Line[] } {
  const { worker } = now;
  const head: Line = [part('⬢ nectary', 'brand'), part(' · worker', 'bold'), ...(worker === null ? [] : [part(` · ${worker.machine}`, 'dim')])];
  if (worker === null) return { head, counts: [] };
  const running = runningOf(worker);
  const waiting = worker.asks.length;
  const free = worker.lends?.free ?? null;
  const old = now.problem !== undefined;
  const count = (mark: Mark, many: number, words: string): Line => (many === 0 ? [part(words, 'dim')] : markedWord(mark, words));
  return {
    head,
    counts: [
      [
        ...(old ? [part('last known: ', 'bad')] : []),
        ...count('run', running, `${running} running`),
        part(' · ', 'dim'),
        ...count('wait', waiting, `${waiting} waiting for your yes`),
        ...(free === null ? [] : [part(' · ', 'dim'), ...count('good', free, `${free} free`)]),
      ],
      [...(old ? [part('was ', 'bad')] : []), marked('run'), part(`${running} `), marked('wait'), part(`${waiting}`), ...(free === null ? [] : [part(' '), marked('good'), part(`${free}`)])],
    ],
  };
}

// ---- the side ------------------------------------------------------------------------------------

function nodeLines(worker: WorkerRow, now: WorkerNow, width: number): Line[] {
  const { mark, word } = nodeWords(worker, now);
  return [
    title('NODE'),
    [marked(mark), part(` ${worker.node.replace(/^https?:\/\//, '')} `, 'bold'), part(word, mark === 'bad' ? 'bad' : 'dim')],
    ...(mark === 'bad' ? folded(NO_ANSWER, 2, width, 'dim') : []),
    ...(worker.partly === undefined ? [] : folded(worker.partly, 2, width, 'wait')),
  ];
}

function lendLines({ lends }: WorkerRow, now: WorkerNow, width: number): Line[] {
  const head = title('LENDS', now.problem === undefined ? '' : 'as last known');
  if (lends === null) return [head, [part('  known once the worker is ready', 'dim')]];
  const words = lendWords(lends, now.now_ms);
  return [
    head,
    [marked(lends.free === null ? 'off' : lends.free > 0 ? 'good' : 'run'), part(` ${words.slots}`)],
    ...folded(`to each ${words.each}`, 2, width, 'dim'),
    ...(words.agents.length === 0 ? folded('no agent CLI', 2, width, 'dim') : words.agents.flatMap((agent) => folded(agent, 2, width))),
    ...words.paused.flatMap((pause) => folded(pause, 2, width, 'wait')),
    ...folded(words.reach, 2, width, 'dim'),
    ...(words.image === null ? [] : folded(words.image, 2, width, 'dim')),
  ];
}

function queenLines({ works_for }: WorkerRow, width: number): Line[] {
  return [
    title('WORKS FOR', works_for.length > 1 ? counted(works_for.length, 'queen') : ''),
    ...(works_for.length === 0 ? [[part('  (nobody yet)', 'dim')]] : []),
    ...works_for.flatMap((queen) => {
      const { runs, more } = queenWords(queen);
      return [spread([part('  '), part(queen.name ?? queen.key, 'bold')], queen.name === undefined ? [] : [part(queen.key, 'dim')], width), ...folded(runs, 2, width), ...more.flatMap((one) => folded(one, 2, width, 'dim'))];
    }),
  ];
}

const latelyLines = ({ lately }: WorkerRow, nowMs: number, width: number): Line[][] =>
  lately.map(({ at_ms, text }) => {
    const when = `${ago(nowMs - at_ms)} ago`.padStart(12);
    return folded(text, when.length + 2, width).map((line, at) => (at === 0 ? [part(when, 'dim'), part('  '), ...line.slice(1)] : line));
  });

export function sideLines(worker: WorkerRow, now: WorkerNow, { width, height }: Size): Line[] {
  const lines = [...nodeLines(worker, now, width), [], ...lendLines(worker, now, width), [], ...queenLines(worker, width)];
  return listed(lines.map((line) => [line]), 0, height);
}

// ---- the middle ----------------------------------------------------------------------------------

function askBlock(ask: AskRow, nowPicked: boolean, width: number): Line[] {
  const more = folded(ask.asks_to, UNDER, width, 'dim');
  return [
    spread([part(nowPicked ? '▸ ' : '  ', 'brand'), ...markedWord('wait', 'waits'), part(` ${short(ask.job_id)}  `, 'dim'), part(`of ${whose(ask)}`, nowPicked ? 'bold' : undefined)], [], width),
    ...more.slice(0, nowPicked ? 4 : 2),
    ...(more.length > (nowPicked ? 4 : 2) ? [[part(`${' '.repeat(UNDER)}and more: enter shows it whole`, 'dim')]] : []),
  ];
}

/** `most`: how many of the lines it printed there is room for. */
function jobBlock(job: JobRow, now: WorkerNow, picked: boolean, width: number, most: number): Line[] {
  const { mark, word } = phaseOf(job);
  const left: Line = [part(picked ? '▸ ' : '  ', 'brand'), ...markedWord(mark, word), part(` ${short(job.job_id)}  `, 'dim'), part(`${kindOf(job)} of ${job.of}`, picked ? 'bold' : undefined)];
  const words = [quiet(job, now.now_ms), goes(job, now.now_ms)].filter((one) => one !== '');
  const lines = job.phase === 'idle' ? [] : job.lines.filter((line) => line.trim() !== '').slice(-most);
  return [
    spread(left, [part(ago(now.now_ms - job.since_ms), 'dim')], width),
    ...words.flatMap((one) => folded(one, UNDER, width, 'dim').slice(0, 1)),
    ...lines.map((line): Line => [part(' '.repeat(UNDER)), part('│ ', 'dark'), part(line, 'dim')]),
  ];
}

function welcome(worker: WorkerRow, now: WorkerNow, width: number): Line[] {
  const room = width - BEE_WIDTH - 2;
  const name: Line = [part('nectary', 'brand')];
  if (now.problem !== undefined) return [name, ...folded(now.problem, 0, room, 'bad').slice(0, 4)];
  if (!worker.ready) return [name, [part('this machine gets ready to work', 'wait')], ...folded(worker.doing ?? '', 0, room, 'dim').slice(0, 3)];
  if (worker.works_for.length === 0) return [name, [part('this machine works for nobody yet')], ...folded('nectary invite worker, where a queen is, gives the line for it', 0, room, 'dim').slice(0, 3)];
  return [
    name,
    [part(`this machine works for ${worker.works_for.length === 1 ? (worker.works_for[0]!.name ?? worker.works_for[0]!.key) : counted(worker.works_for.length, 'queen')}`)],
    ...folded(worker.renewing ? 'it starts again by itself, as it is now on disk, once what runs has ended' : worker.doing === null ? `it runs for ${ago(now.now_ms - worker.since_ms)}, with this screen closed too` : `now: ${worker.doing}`, 0, room, 'dim').slice(0, 3),
  ];
}

function allMiddle({ ui, now }: Shown, worker: WorkerRow, { width, height }: Size, depth: Depth): Line[] {
  const rows = rowsOf(now);
  const at = pickedAt(ui, now);
  const asks = worker.asks.length;
  const running = runningOf(worker);
  const old: Line = now.as_of_ms === undefined ? [] : [part(`, as of ${ago(now.now_ms - now.as_of_ms)} ago`, 'bad')];
  const here: Line[] = [
    [...title('HERE NOW', worker.jobs.length === 0 && running === 0 ? 'nothing runs' : `${running} running`), ...old],
    // Which they are is what the page of the worker gives, and there is none.
    ...(worker.partly !== undefined && running > 0 ? folded(worker.partly, 2, width, 'dim') : []),
  ];
  const blocksWith = (most: number): Line[][] => {
    const blocks = rows.map(({ ask, job }, index): Line[] => [
      ...(index === 0 && asks > 0 ? [title('WAITING FOR YOUR YES', asks > 1 ? String(asks) : '')] : []),
      ...(index === asks ? [...(asks > 0 ? [[]] : []), ...here] : []),
      ...(ask === undefined ? jobBlock(job!, now, index === at, width, most) : askBlock(ask, index === at, width)),
    ]);
    if (rows.length === asks) blocks.push([...(asks > 0 ? [[]] : []), ...here]);
    return blocks;
  };
  const rowsIn = (blocks: Line[][]): number => blocks.reduce((sum, block) => sum + block.length, 0);
  const hello = width >= BEE_WIDTH + MIN_BESIDE_BEE ? [...beeside(welcome(worker, now, width), depth), []] : [];
  // What runs is what the screen is for: its last lines before the bee, and the bee before what happened lately.
  let most = MOST_LINES;
  while (most > 1 && rowsIn(blocksWith(most)) + LATELY_ROWS > height) most -= 1;
  const blocks = blocksWith(most);
  const used = rowsIn(blocks);
  if (used > height) return listed(blocks, at, height);
  const top = used + hello.length + LATELY_ROWS <= height ? hello : [];
  const lately: Line[] = [];
  for (const one of latelyLines(worker, now.now_ms, width)) if (top.length + used + 2 + lately.length + one.length <= height) lately.push(...one);
    else break;
  return [...top, ...blocks.flat(), ...(lately.length === 0 ? [] : [[], title('LATELY'), ...lately])];
}

/** All that a job asks, to be read before a yes; nothing in it is cut or left out. */
function askLines(ask: AskRow, width: number): Line[] {
  const bullet = (text: string): Line[] => whole(text, width, 'bold');
  return [
    ...(ask.hosts.length === 0 ? [] : [[part('To reach')], ...ask.hosts.flatMap(bullet), []]),
    ...(ask.image === undefined ? [] : [[part('To run in the image')], ...bullet(ask.image), []]),
    ...(ask.setup === undefined ? [] : [...folded('To have this run over its image, in Docker, with the rights to install. What comes out is kept for later jobs:', 0, width), ...ask.setup.flatMap((line) => whole(line, width, 'run')), []]),
    ...folded('Yes, once: this job alone. Nothing is wider after it.', 0, width),
    ...folded(`Yes, always: every job of ${whose(ask)} from now on may ${ask.always}.`, 0, width),
    ...folded('To say no, leave it: the job goes on waiting, goes to another worker that gives it, or is stopped by its queen.', 0, width, 'dim'),
  ];
}

const askTop = (ask: AskRow, width: number): Line[] => [[...markedWord('wait', 'waits'), part(` ${short(ask.job_id)}  `, 'dim')], ...whole(`of ${whose(ask)}, for your yes`, width), []];

/** What is read from its top, with a line under it for how much more there is. */
function reading(top: Line[], lines: Line[], ui: Ui, { height }: Size): { shown: Line[]; down: number; under: number; page: number } {
  const room = Math.max(0, height - top.length - 1);
  const { shown, down, under } = fromTop(lines, ui.down, room);
  const words = [...(down > 0 ? [`↑ ${counted(down, 'line')} above`] : []), ...(under > 0 ? [`↓ ${counted(under, 'more line')}`] : [])].join(' · ');
  return { shown: [...top, ...shown, ...(words === '' ? [] : [[part(`  ${words}`, under > 0 ? 'wait' : 'dim')]])], down, under, page: room };
}

const askReading = (ask: AskRow, ui: Ui, { width, height }: Size): ReturnType<typeof reading> => {
  // On a short one who asks goes up with the rest: what is asked keeps the room.
  const top = askTop(ask, width);
  return height > top.length + 6 ? reading(top, askLines(ask, width), ui, { width, height }) : reading([], [...top, ...askLines(ask, width)], ui, { width, height });
};

const lendsReading = (worker: WorkerRow, now: WorkerNow, ui: Ui, size: Size): ReturnType<typeof reading> =>
  reading(
    [],
    [
      ...nodeLines(worker, now, size.width),
      [],
      ...lendLines(worker, now, size.width),
      [],
      ...queenLines(worker, size.width),
      [],
      title('LATELY'),
      ...(worker.lately.length === 0 ? [[part('  (nothing yet)', 'dim')]] : latelyLines(worker, now.now_ms, size.width).flat()),
    ],
    ui,
    size,
  );

function jobTop(job: JobRow, now: WorkerNow, { width, height }: Size): { top: Line[]; room: number } {
  const { mark, word } = phaseOf(job);
  const words = [quiet(job, now.now_ms), goes(job, now.now_ms)].filter((one) => one !== '');
  const top: Line[] = [
    spread([...markedWord(mark, word), part(` ${short(job.job_id)}  `, 'dim'), part(`${kindOf(job)} of ${job.of}`, 'bold')], [part(ago(now.now_ms - job.since_ms), 'dim')], width),
    ...words.flatMap((one) => folded(one, 2, width, 'dim')),
    [],
  ];
  const kept = top.slice(0, Math.max(1, height - 4));
  return { top: kept, room: Math.max(1, height - kept.length - 1) };
}

function jobMiddle({ ui, now }: Shown, size: Size): Line[] {
  const job = openJob(ui, now);
  if (job === null) return [[part(`job ${short(ui.picked?.job_id ?? '')}`, 'bold')], [], ...folded('It is not here any more: how it ended is under LATELY, with l.', 0, size.width, 'dim')];
  const { top, room } = jobTop(job, now, size);
  const { shown, back } = tailOf(job.lines.map((line): Line => [part(line)]), ui.back, room);
  const about = job.lines.length === 0 ? '' : back === 0 ? 'its last lines' : `${counted(back, 'line')} further down`;
  return [...top, title('PRINTED', about), ...(job.lines.length === 0 ? [[part(job.phase === 'idle' ? '  (nothing)' : '  (nothing yet)', 'dim')]] : shown)];
}

function askMiddle({ ui, now }: Shown, size: Size): Line[] {
  const ask = openAsk(ui, now);
  if (ask !== null) return askReading(ask, ui, size).shown;
  return [[part(`job ${short(ui.picked?.job_id ?? '')}`, 'bold')], [], ...folded('It waits for this yes no more: it was let, it went elsewhere or was stopped, or it asks for something else since.', 0, size.width, 'dim')];
}

/** Where in what is open there is to go, on a terminal of that size; and whether the end of all a job asks is on it. */
export function held(ui: Ui, now: WorkerNow, size: Size): { back: number; down: number; page: number; end: boolean } {
  const { middle } = rooms(size);
  const ask = ui.view === 'ask' ? openAsk(ui, now) : null;
  const job = ui.view === 'job' ? openJob(ui, now) : null;
  if (ask !== null) {
    const { down, under, page } = askReading(ask, ui, middle);
    return { back: 0, down, page, end: under === 0 && middle.height > 1 && middle.width >= MIN_READ_WIDTH };
  }
  if (job !== null) {
    const { room } = jobTop(job, now, middle);
    return { back: Math.min(ui.back, Math.max(0, job.lines.length - room)), down: 0, page: room, end: false };
  }
  if (ui.view !== 'lends' || now.worker === null) return { back: 0, down: 0, page: middle.height, end: false };
  const { down, page } = lendsReading(now.worker, now, ui, middle);
  return { back: 0, down, page, end: false };
}

/** The whole screen: exactly as many rows as there are, none wider than it. */
export function workerLines(shown: Shown, size: Size, depth: Depth): Line[] {
  const { ui, now } = shown;
  const { worker } = now;
  const { middle, side } = rooms(size);
  const { head, counts } = headOf(now);
  const asked = ui.asking === null ? null : openAsk(ui, now);
  const node = worker === null ? null : nodeWords(worker, now);
  const saying: Line =
    ui.asking !== null
      ? [part('Always, from now on?', 'bad'), part(asked === null ? '' : `  every job of ${whose(asked)}: ${asked.always}`, 'bold')]
      : ui.said !== null
        ? [part(ui.said.text, ui.said.style)]
        : now.problem !== undefined
          ? [marked('bad'), part(` ${now.problem}`, 'bad')]
          : // With no side there is nowhere else to see it.
            side === null && node?.mark === 'bad'
            ? [marked('bad'), part(` ${worker!.node.replace(/^https?:\/\//, '')}: ${node.word}`, 'bad')]
            : [];
  const middleOf = (): Line[] => {
    if (worker === null) return [[part(now.problem === undefined ? 'asking the worker of this machine' : 'nothing is known of the worker of this machine', 'dim')]];
    if (ui.view === 'ask') return askMiddle(shown, middle);
    if (ui.view === 'job') return jobMiddle(shown, middle);
    return ui.view === 'lends' ? lendsReading(worker, now, ui, middle).shown : allMiddle(shown, worker, middle, depth);
  };
  return compose({ head, counts, middle: middleOf(), side: side === null || worker === null ? [] : sideLines(worker, now, side), said: saying, keys: keysOf(ui, now, shown.whole) }, size);
}

// ---- in bare text --------------------------------------------------------------------------------

/** The same things once, for a pipe: whole, with no mark and no escape. */
export function plainText(now: WorkerNow): string {
  const { worker, now_ms: at } = now;
  const lines: string[] = now.problem === undefined ? [] : [now.problem];
  if (worker !== null) {
    const { word } = nodeWords(worker, now);
    lines.push(
      `worker ${worker.machine} (${worker.key}): runs for ${ago(at - worker.since_ms)}, process ${worker.pid}`,
      ...(worker.doing === null ? [] : [`now: ${worker.doing}`]),
      ...(worker.renewing ? ['it starts again by itself, as it is now on disk, once what runs has ended'] : []),
      `node ${worker.node}: ${word}${worker.node_answers === false ? `: ${NO_ANSWER}` : ''}`,
      ...(worker.partly === undefined ? [] : [worker.partly]),
      ...plainLends(worker, at),
      `works for: ${worker.works_for.length === 0 ? 'nobody yet' : counted(worker.works_for.length, 'queen')}`,
      ...worker.works_for.flatMap((queen) => {
        const { runs, more } = queenWords(queen);
        return [`  ${queen.name === undefined ? queen.key : `${queen.name} (${queen.key})`}  ${runs}`, ...more.map((one) => `    ${one}`)];
      }),
      `jobs that wait for a yes: ${worker.asks.length}`,
      ...worker.asks.flatMap(plainAsk),
      `jobs here: ${worker.partly === undefined ? worker.jobs.length : `${worker.running} running`}`,
      ...rowsOf(now).flatMap(({ job }) => (job === undefined ? [] : plainJob(job, at))),
      `lately: ${worker.partly !== undefined ? 'not known' : worker.lately.length === 0 ? 'nothing yet' : ''}`,
      ...worker.lately.map(({ at_ms, text }) => `  ${ago(at - at_ms)} ago  ${text}`),
    );
  }
  return `${lines.map((line) => line.trimEnd()).join('\n')}\n`;
}

function plainLends({ lends }: WorkerRow, nowMs: number): string[] {
  if (lends === null) return ['lends: known once the worker is ready'];
  const words = lendWords(lends, nowMs);
  return [`lends: ${words.slots}`, `  to each ${words.each}`, `  agents: ${words.agents.join('; ') || 'none'}`, ...words.paused.map((pause) => `  ${pause}`), `  ${words.reach}`, ...(words.image === null ? [] : [`  ${words.image}`])];
}

function plainAsk(ask: AskRow): string[] {
  return [
    `  ${short(ask.job_id)}  of ${whose(ask)}  asks to ${ask.asks_to}`,
    ...(ask.setup === undefined ? [] : ['    its setup, whole:', ...ask.setup.map((line) => `    | ${line}`)]),
    `    nectary allow ${short(ask.job_id)} --once: this job alone`,
    `    nectary allow ${short(ask.job_id)} --always: every job of ${whose(ask)} from now on may ${ask.always}`,
  ];
}

function plainJob(job: JobRow, nowMs: number): string[] {
  return [
    `  ${short(job.job_id)}  ${phaseOf(job).word}  ${ago(nowMs - job.since_ms)}  ${kindOf(job)} of ${job.of}`,
    ...[quiet(job, nowMs), goes(job, nowMs)].flatMap((one) => (one === '' ? [] : [`    ${one}`])),
    ...(job.phase === 'idle' ? [] : job.lines.slice(-MOST_LINES).map((line) => `    | ${line}`)),
  ];
}
