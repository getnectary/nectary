// The queen's screen, as pure functions from what is known to lines: hers in colours, for a terminal, and the same
// things once in bare text, for whatever reads a pipe.

import { isSettled } from '../../protocol/index.ts';
import type { LendLine } from '../lend-line.ts';
import { markOf, type Depth, type Mark } from '../look.ts';
import { ago, short, type Size } from '../screen.ts';
import { BEE_WIDTH, beeside } from './bee.ts';
import { compose, folded, listed, marked, markedWord, part, rooms, spread, tailOf, title, whole, type Line } from './lines.ts';
import { invitable, keysOf, pickedAt, rowsOf, type Ui } from './queen-keys.ts';
import type { JobNow, JobRow, ProjectRow, QueenNow, WorkerRow } from './queen-state.ts';
import { counted } from './text.ts';

export interface Shown {
  ui: Ui;
  now: QueenNow;
  /** The job that is open; null while it is asked for. */
  job: JobNow | null;
  /** The line for a worker; null while it is made. */
  line: (LendLine & { project: string }) | null;
}

const SETTLED_WAIT = 9;
/** Under the mark, the state and the id. */
const UNDER = 5;
const MIN_BESIDE_BEE = 30;

const lasting = (job: JobRow, nowMs: number): string => ago(job.in_state_ms + nowMs - job.at_ms);
const whatOf = (job: JobRow): string => job.what ?? '(started elsewhere with the key of this queen)';

function counts({ projects }: QueenNow): { online: number; running: number; waiting: number; ended: number } {
  const open = projects.flatMap((one) => one.open);
  return {
    online: projects.flatMap((one) => one.workers).filter((worker) => worker.online).length,
    running: open.filter((job) => markOf(job.state) === 'run').length,
    waiting: open.filter((job) => markOf(job.state) !== 'run').length,
    ended: projects.flatMap((one) => one.ended).length,
  };
}

/** Of when the oldest of it is, when not all of it is of now. */
function asOf({ projects }: QueenNow): number | null {
  const old = projects.flatMap(({ as_of_ms }) => (as_of_ms === undefined ? [] : [as_of_ms]));
  return old.length === 0 ? null : Math.min(...old);
}

function headOf(now: QueenNow): { head: Line; counts: Line[] } {
  const { online, running, waiting } = counts(now);
  const { projects } = now;
  const old: Line = asOf(now) === null ? [] : [part('last known: ', 'bad')];
  const about = projects.length === 1 ? projects[0]!.name : projects.length === 0 ? 'no queen yet' : `${projects.length} on this machine`;
  const count = (mark: Mark, many: number, words: string): Line => (many === 0 ? [part(words, 'dim')] : markedWord(mark, words));
  return {
    head: [part('⬢ nectary', 'brand'), part(projects.length > 1 ? ' · queens' : ' · queen', 'bold'), part(` · ${about}`, 'dim')],
    counts: [
      [...old, ...count('good', online, `${counted(online, 'worker')} online`), part(' · ', 'dim'), ...count('run', running, `${running} running`), part(' · ', 'dim'), ...count('wait', waiting, `${waiting} waiting`)],
      [...(old.length === 0 ? [] : [part('was ', 'bad')]), marked('good'), part(`${online} `), marked('run'), part(`${running} `), marked('wait'), part(`${waiting}`)],
    ],
  };
}

// ---- the side ------------------------------------------------------------------------------------

function nodeWords(one: ProjectRow, { now_ms, problem }: Pick<QueenNow, 'now_ms' | 'problem'>): { mark: Mark; word: string; more: string } {
  const since = now_ms - one.since_ms;
  if (one.node === undefined) return { mark: 'bad', word: 'cannot be read', more: one.why ?? '' };
  if (problem !== undefined) return { mark: 'off', word: 'not known now', more: '' };
  if (one.answers === null) return { mark: 'wait', word: 'being asked', more: '' };
  return one.answers ? { mark: 'good', word: 'answers', more: '' } : { mark: 'bad', word: since < 1_000 ? 'does not answer' : `no answer for ${ago(since)}`, more: one.why ?? '' };
}

/** A node once, however many projects go through it and get the same of it. */
function nodeLines(now: QueenNow, width: number): Line[] {
  const seen = new Map<string, Line[]>();
  for (const one of now.projects) {
    const { mark, word, more } = nodeWords(one, now);
    const key = `${one.node ?? one.dir} ${one.answers}`;
    if (seen.has(key)) continue;
    seen.set(key, [[marked(mark), part(` ${one.node === undefined ? one.name : new URL(one.node).host} `, 'bold'), part(word, mark === 'bad' ? 'bad' : 'dim')], ...(more === '' ? [] : folded(more, 2, width, 'dim').slice(0, 3))]);
  }
  return [title('NODE'), ...(seen.size === 0 ? [[part('  (none)', 'dim')]] : [...seen.values()].flat())];
}

export function workerWord(worker: WorkerRow): { mark: Mark; word: string } {
  if (!worker.online) return { mark: 'off', word: 'offline' };
  return worker.free_slots > 0 ? { mark: 'good', word: `${counted(worker.free_slots, 'slot')} free` } : { mark: 'run', word: 'busy' };
}

const seenWords = (worker: WorkerRow, nowMs: number): string => (worker.last_seen_ms === null ? 'never seen' : `last seen ${ago(nowMs - worker.last_seen_ms)} ago`);

function workerLines(worker: WorkerRow, jobs: JobRow[], nowMs: number, width: number): Line[] {
  const { mark, word } = workerWord(worker);
  // Why a job waits is told by the key of each worker: beside its name, one leads to the other.
  const key: Line = worker.name === worker.key ? [] : [part(worker.key, 'dim')];
  const lines: Line[] = [spread([marked(mark), part(` ${worker.name} `, 'bold'), part(word, mark === 'run' ? 'run' : 'dim')], key, width)];
  if (!worker.online) return [...lines, [part(`  ${seenWords(worker, nowMs)}`, 'dim')]];
  lines.push(...folded(worker.runs.length === 0 ? 'runs nothing now' : `runs ${worker.runs.join(', ')}`, 2, width).slice(0, 2));
  if (worker.offers.length > 0) lines.push(...folded(`has ${worker.offers.join(', ')}`, 2, width, 'dim').slice(0, 2));
  for (const pause of worker.paused) lines.push(...folded(pause, 2, width, 'wait').slice(0, 2));
  for (const id of worker.busy_with) {
    const job = jobs.find((one) => one.id === id)!;
    lines.push([part('  '), marked(markOf(job.state)), part(` ${short(id)} `, 'dim'), part(whatOf(job))]);
  }
  return lines;
}

/** `rows`: what there is no room for is counted. */
export function sideLines(now: QueenNow, { width, height }: Size): Line[] {
  const several = now.projects.length > 1;
  const waiting = now.projects.flatMap((one) => one.open.filter((job) => markOf(job.state) === 'wait'));
  const online = now.projects.flatMap((one) => one.workers.map((worker) => ({ worker, jobs: one.open, project: one.name }))).sort((a, b) => Number(b.worker.online) - Number(a.worker.online));
  const lines: Line[] = [
    ...nodeLines(now, width),
    [],
    title('WORKERS', asOf(now) === null ? '' : 'as last known'),
    ...(online.length === 0 ? [[part('  (none yet)', 'dim')]] : []),
    ...online.flatMap(({ worker, jobs, project }) => {
      const [first, ...more] = workerLines(worker, jobs, now.now_ms, width);
      return [first!, ...(several ? [[part(`  for ${project}`, 'dim')]] : []), ...more];
    }),
    [],
    title('WAITING'),
    ...(waiting.length === 0 ? [[part('  (nothing)', 'dim')]] : []),
    ...waiting.map((job): Line => [marked('wait'), part(` ${lasting(job, now.now_ms)} `, 'wait'), part(`${short(job.id)} `, 'dim'), part(whatOf(job))]),
  ];
  return listed(lines.map((line) => [line]), 0, height);
}

// ---- the middle ----------------------------------------------------------------------------------

/** How long ago is at the end of the row, and goes on there; in the words of one that ended it would stand still. */
const undated = (summary: string): string => summary.replace(/ [\d.]+(?:ms|[smh])(?: [\d.]+[smh])? ago/, '');

/** What a row of the list says under itself: why it waits, what it does, or how it ended. */
function underJob(job: JobRow, width: number, picked: boolean): Line[] {
  if (isSettled(job.state)) {
    if (!picked) return markOf(job.state) === 'bad' ? folded(undated(job.summary), UNDER, width, 'dim').slice(0, 1) : [];
    return [...folded(undated(job.summary), UNDER, width, 'dim').slice(0, 3), ...(job.worker_said === undefined ? [] : folded(`the worker says: ${job.worker_said}`, UNDER, width, 'dim').slice(0, 2))];
  }
  if (job.state === 'queued') return folded(job.summary, UNDER, width, 'dim').slice(0, picked ? 6 : 2);
  const margin = part(' '.repeat(UNDER));
  const step = job.step ?? (job.state === 'leased' ? 'starting' : 'running');
  const stalled = job.reason === 'stalled';
  return [
    [margin, part(step, 'run'), ...(stalled ? [part(' · stalled', 'bad')] : []), ...(job.last_line === undefined ? [part(' · nothing printed yet', 'dim')] : [part(' │ ', 'dark'), part(job.last_line, 'dim')])],
    ...(picked && stalled ? folded(job.summary, UNDER, width, 'dim').slice(0, 2) : []),
  ];
}

function jobBlock({ row, project }: ReturnType<typeof rowsOf>[number], now: QueenNow, width: number, picked: boolean, several: boolean): Line[] {
  const mark = markOf(row.state);
  const left: Line = [part(picked ? '▸ ' : '  ', 'brand'), ...markedWord(mark, row.state.padEnd(SETTLED_WAIT)), part(` ${short(row.id)}  `, 'dim'), part(whatOf(row), picked ? 'bold' : undefined)];
  const since = part(lasting(row, now.now_ms), 'dim');
  const where: Line[] = [...(several ? [[part(project, 'dim')]] : []), ...(row.worker === undefined ? [] : [[part(row.worker)]])];
  // On a narrow one what the job is comes first, and what else there is to say of it is a line below.
  if (width >= 60) return [spread(left, [...where.flatMap((one) => [...one, part(' · ', 'dim')]), since], width), ...underJob(row, width, picked)];
  return [spread(left, [since], width), ...(where.length === 0 ? [] : [[part(' '.repeat(UNDER)), ...where.flatMap((one, at) => [...(at === 0 ? [] : [part(' · ', 'dim')]), ...one])]]), ...underJob(row, width, picked)];
}

function welcome(now: QueenNow, width: number): Line[] {
  const { online } = counts(now);
  if (now.problem !== undefined) return [[part('nectary', 'brand')], ...folded(now.problem, 0, width - BEE_WIDTH - 2, 'bad').slice(0, 4)];
  if (!now.read) return [[part('nectary', 'brand')], [part('asking the queen of this machine', 'dim')]];
  if (now.projects.length === 0) return [[part('nectary', 'brand')], [part('this machine sends no work yet')], [part('nectary connect <node>', 'section')]];
  if (now.projects.every(({ answers, node }) => answers === null && node !== undefined)) return [[part('nectary', 'brand')], [part('asking the node', 'dim')]];
  return [[part('nectary', 'brand')], [part(online === 0 ? 'no worker is online: i makes the line that invites one' : `${counted(online, 'worker')} online for what you send`)], [part('nectary jobs start sends a job, and so does your agent', 'dim')]];
}

function jobsMiddle({ ui, now }: Shown, { width, height }: Size, depth: Depth): Line[] {
  const rows = rowsOf(now);
  const at = pickedAt(ui, now);
  const several = now.projects.length > 1;
  const open = rows.filter(({ row }) => !isSettled(row.state)).length;
  const old = asOf(now);
  const top: Line[] = [[...title('JOBS', open === 0 ? 'none waits or runs' : `${open} that wait or run`), ...(old === null ? [] : [part(`, as of ${ago(now.now_ms - old)} ago`, 'bad')])], ...now.projects.flatMap((one) => (one.cut === undefined ? [] : folded(`not all of them: ${one.cut}`, 2, width, 'wait').slice(0, 2)))];
  const blocks = rows.map((one, index): Line[] => [
    ...(index === 0 ? top : []),
    ...(index === open ? [[], title('ENDED LATELY')] : []),
    ...jobBlock(one, now, width, index === at, several),
  ]);
  if (rows.length === 0) blocks.push(top);
  const hello = beeside(welcome(now, width), depth);
  const used = blocks.reduce((sum, block) => sum + block.length, 0);
  // The bee is there while the work leaves room for it.
  if (width >= BEE_WIDTH + MIN_BESIDE_BEE && used + hello.length + 1 <= height) return [...hello, [], ...blocks.flat()];
  return listed(blocks, at, height);
}

const said = (who: string, text: string | undefined, width: number): Line[] => (text === undefined ? [] : folded(`the ${who} says: ${text}`, 2, width, 'dim').slice(0, 3));

/** What is said of the open job over what it prints, and the rows that are left for that. */
function jobTop({ row, timeline, attempts }: JobNow, now: QueenNow, { width, height }: Size): { top: Line[]; room: number } {
  const mark = markOf(row.state);
  const passed = now.now_ms - row.at_ms;
  const top: Line[] = [
    spread([...markedWord(mark, row.state), part(` ${short(row.id)}  `, 'dim'), part(whatOf(row), 'bold')], [...(row.worker === undefined ? [] : [part(row.worker), part(' · ', 'dim')]), part(lasting(row, now.now_ms), 'dim')], width),
    ...folded(row.summary, 2, width).slice(0, 6),
    ...said('worker', row.worker_said, width),
    ...said('node', row.node_said, width),
    [],
    title('TIMELINE', attempts > 1 ? `${attempts} attempts` : ''),
    ...(timeline.length === 0 ? [[part('  (nothing yet)', 'dim')]] : []),
    ...timeline.slice(-Math.max(3, Math.floor(height / 4))).map(({ ago_ms, event, to }): Line => [part(`  ${`${ago(ago_ms + passed)} ago`.padStart(12)}  `, 'dim'), ...markedWord(markOf(to), to.padEnd(SETTLED_WAIT)), part(` ${event}`, 'dim')]),
    [],
  ];
  // What it prints is what the screen was opened for: it keeps some rows whatever there is to say above.
  const kept = top.slice(0, Math.max(1, height - 4));
  return { top: kept, room: Math.max(1, height - kept.length - 1) };
}

/** How many lines before the end one can go, on a terminal of that size. */
export const farthestBack = (job: JobNow, now: QueenNow, size: Size): number => Math.max(0, job.lines.length - jobTop(job, now, rooms(size).middle).room);

function jobMiddle({ ui, job, now }: Shown, size: Size): Line[] {
  if (job === null) return [[part(`job ${short(ui.picked?.id ?? '')}`, 'bold')], [], [part('asking for it', 'dim')]];
  const { row, lines } = job;
  const { top, room } = jobTop(job, now, size);
  const { shown, back } = tailOf(lines.map((line): Line => [part(line)]), ui.back, room);
  const about = lines.length === 0 ? '' : back === 0 ? (lines.length === 1 ? 'one line' : `its last ${lines.length} lines`) : `${counted(back, 'line')} further down`;
  return [...top, title('PRINTED', about), ...(lines.length === 0 ? [[part(isSettled(row.state) ? '  (nothing)' : '  (nothing yet)', 'dim')]] : shown)];
}

function whomMiddle({ ui, now }: Shown, { width, height }: Size): Line[] {
  const whom = invitable(now);
  const at = Math.min(ui.whom, whom.length - 1);
  return [title('INVITE A WORKER', 'for which queen'), [], ...listed(whom.map(({ name, node }, index) => [spread([part(index === at ? '▸ ' : '  ', 'brand'), part(name, index === at ? 'bold' : undefined)], [part(new URL(node!).host, 'dim')], width)]), at, height - 2)];
}

export const joinLine = ({ code }: LendLine): string => `nectary join ${code}`;
export const installLine = ({ install, code }: LendLine): string | null => (install === null ? null : `${install} ${code}`);

function lineMiddle({ line, now, ui }: Shown, { width, height }: Size): Line[] {
  // Why there is none is under this.
  if (line === null) return [title('INVITE A WORKER'), [], [part(ui.said === null ? 'making the line' : 'there is no line', 'dim')]];
  const install = installLine(line);
  const lines = [
    title('INVITE A WORKER', `for ${line.project}`),
    [],
    ...folded('On the machine that is to work for her:', 0, width),
    ...whole(joinLine(line), width, 'run'),
    ...(install === null ? [] : [[], ...folded('Where Nectary is not installed, this does it too:', 0, width), ...whole(install, width, 'run')]),
    [],
    ...folded(`A secret: whoever uses it first gets in. For one machine, good for ${ago(line.until_ms - now.now_ms)} more.`, 0, width, 'wait'),
    ...(line.alone ? folded('The node is reached by an address of this machine only: another one needs a node started with --listen.', 0, width, 'bad') : []),
    ...folded('It is written on your terminal, in one piece to copy, when you leave with q.', 0, width, 'dim'),
  ];
  return lines.slice(0, height);
}

/** The whole screen: exactly as many rows as there are, none wider than it. */
export function queenLines(shown: Shown, size: Size, depth: Depth): Line[] {
  const { ui, now, job } = shown;
  const { middle, side } = rooms(size);
  const { head, counts: right } = headOf(now);
  const opened = job?.row ?? null;
  const asked = ui.asking === null ? undefined : (rowsOf(now).find(({ ref }) => ref.id === ui.asking!.id)?.row ?? opened);
  const failing = now.projects.find((one) => one.answers === false || one.node === undefined);
  const saying: Line =
    ui.asking !== null
      ? [part(`Stop job ${short(ui.asking.id)}?`, 'bad'), part(asked == null ? '' : `  ${whatOf(asked)}`, 'bold')]
      : ui.said !== null
        ? [part(ui.said.text, ui.said.style)]
        : now.problem !== undefined
          ? [marked('bad'), part(` ${now.problem}`, 'bad')]
          : // With no side there is nowhere else to see it.
            side === null && failing !== undefined
            ? [marked('bad'), part(` ${failing.node === undefined ? failing.name : new URL(failing.node).host}: ${nodeWords(failing, now).word}${failing.why === undefined ? '' : `, ${failing.why}`}`, 'bad')]
            : [];
  const views = { jobs: () => jobsMiddle(shown, middle, depth), job: () => jobMiddle(shown, middle), whom: () => whomMiddle(shown, middle), line: () => lineMiddle(shown, middle) };
  return compose({ head, counts: right, middle: views[ui.view](), side: side === null ? [] : sideLines(now, side), said: saying, keys: keysOf(ui, now, opened) }, size);
}

// ---- in bare text --------------------------------------------------------------------------------

const row = (...cells: Array<string | false | undefined>): string => cells.filter((cell) => cell !== undefined && cell !== false && cell !== '').join('  ');

/** The same things once, for a pipe: whole, with no mark and no escape. */
export function plainText(now: QueenNow): string {
  const lines: string[] = [];
  if (now.problem !== undefined) lines.push(now.problem);
  if (now.problem === undefined && now.projects.length === 0) lines.push('this machine sends no work yet: nectary connect <node>');
  for (const one of now.projects) {
    if (lines.length > 0) lines.push('');
    lines.push(`queen ${one.name}`);
    const { word, more } = nodeWords(one, now);
    if (one.node === undefined) {
      lines.push(`  ${word}: ${more}`);
      continue;
    }
    lines.push(`node ${one.node}: ${word}${more === '' ? '' : `: ${more}`}`);
    if (one.answers !== true) continue;
    lines.push(`workers: ${one.workers.length}`);
    for (const worker of one.workers) {
      lines.push(row(`  ${worker.name}${worker.name === worker.key ? '' : ` (${worker.key})`}`, workerWord(worker).word, !worker.online && seenWords(worker, now.now_ms)));
      if (!worker.online) continue;
      lines.push(`    runs ${worker.runs.join(', ') || 'nothing now'}`);
      if (worker.offers.length > 0) lines.push(`    has ${worker.offers.join(', ')}`);
      lines.push(...worker.paused.map((pause) => `    ${pause}`));
      if (worker.busy_with.length > 0) lines.push(`    busy with ${worker.busy_with.map(short).join(', ')}`);
    }
    lines.push(`jobs that wait or run: ${one.open.length}${one.cut === undefined ? '' : ` (not all of them: ${one.cut})`}`, ...one.open.flatMap((job) => plainJob(job, now.now_ms)));
    lines.push(`jobs that ended lately: ${one.ended.length}`, ...one.ended.flatMap((job) => plainJob(job, now.now_ms)));
  }
  return `${lines.map((line) => line.trimEnd()).join('\n')}\n`;
}

function plainJob(job: JobRow, nowMs: number): string[] {
  return [
    row(`  ${short(job.id)}`, job.state, lasting(job, nowMs), job.worker !== undefined && `on ${job.worker}`, whatOf(job)),
    `    ${job.summary}`,
    ...(job.step === undefined ? [] : [`    step: ${job.step}`]),
    ...(job.last_line === undefined || isSettled(job.state) ? [] : [`    last line: ${job.last_line}`]),
    ...(job.worker_said === undefined ? [] : [`    the worker says: ${job.worker_said}`]),
    ...(job.node_said === undefined ? [] : [`    the node says: ${job.node_said}`]),
  ];
}
