// The bridge as plain commands: what the owner types, and what a queen with a shell runs in the
// background. Another front on the same tools the MCP server offers, so `--json` prints exactly
// what the tool of that name answers.
//
// `wait` is the reason it exists: it has no cap, survives a node that is away, shows the work as
// it goes, and ends with an exit code that says how the job ended.

import { asNectaryError, NectaryError, type JobState } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import type { AsideEntry, JobView, LogsAnswer, OpenJob, ResultView, SendAnswer, WaitAnswer, WorkerView } from './bridge.ts';
import type { BridgeCalls } from './calls.ts';
import { tools } from './mcp.ts';
import { errorWords, isNodeError, oneLine, sayError } from './said.ts';
import { duration, printable } from './words.ts';

/** How `wait` says the job ended. 2 is also what every command answers for an error. */
export const EXIT = { ok: 0, failed: 1, error: 2, lost: 3, expired: 4, cancelled: 5, closed: 6, unsettled: 7 } as const;

/** How long `wait` goes between looks at the work's output. State changes show sooner. */
export const FOLLOW_EVERY_MS = 5_000;
/** With nothing new for this long, `wait` says that the job is still there, and how it is. */
export const STILL_EVERY_MS = 60_000;

export const COMMANDS_HELP = `Usage: node src/cli/jobs.ts <command> [flags]

queen: the machine that sends work, this one. worker: a machine that runs jobs. node: what hands them on between the two

  start --agent <cli>[,<cli>] --instructions <file|-> [--model <name>]   start an agent job
                                      a model by a name that workers shows; without it, the first of the worker's
        --context <from>[=<to>]  what the agent is to work by (repeatable): the rules of the repository, such as AGENTS.md, or
                               the folder of a skill. It loads none by itself, not even those among the files
  start [flags] -- <command> [args]                                    start a command job
        --file <from>[=<to>]   pass a file or folder (repeatable); the last = splits, so a name
                               with = in it ends in one: --file 'a=b=' is the file a=b
        --exclude <name|path>  leave it out of every folder passed (repeatable): .git, build/tmp
        --ref <json>           an input the worker fetches itself (repeatable):
                               {"kind":"git","url":...,"commit":...,"path":...} or {"kind":"url","url":...,"sha256":...,"path":...}
                               its host, and any it redirects to, must be in the egress of --needs
        --needs <json>         sandbox, resources, egress, max_wall_s, stall_s...
        --attempts <n>  --request-id <id>
  wait <job> [--max-s <n>]            follow the job until it ends
  status <job>                        what it is doing, why, since when
  logs <job>                          the last lines it printed
  result <job>                        its message and files
  get <job> <file> [--to <path>]      a file of the result; without --to, to stdout
        --to is any path you can write, but in --dir or the key's file; never through a link
        --force                replace the file at --to; without it, one that is there is kept
  send <job> --instructions <file|->  more instructions for an agent job that ended, done or failed: it goes on in
                               the folder it left, while its worker keeps it (status says until when), else in a new job
  stop <job> [--reason <text>]        cancel it
  close <job>                         done with it: the node may delete its results, and its worker drops its folder
  workers                             the workers and what they offer
  open                                every job that waits or runs, and its last line
  aside                               entries of the journal the bridge could not check, and why
  aside --remove <id>|--all           take them out of the journal for good
  line                                those that are open in a few words, for a status line; nothing when none is
  page                                opens the page of the jobs of this machine, as nectary queen does
        --port <n>             for the jobs of this folder's queen alone, until the command is stopped

Every command: --json (what the MCP tool answers), --dir <.nectary>, --node <url>, --worker <id>, --key <file>
(--donor, the word before, is still taken for --worker)
wait exits 0 done, 1 failed, 3 lost, 4 expired, 5 cancelled, 6 closed, 7 still going after --max-s; 2 is an error
`;

export interface CommandFlags {
  json?: boolean;
  agent?: string;
  instructions?: string;
  model?: string;
  file?: string[];
  context?: string[];
  exclude?: string[];
  ref?: string[];
  needs?: string;
  attempts?: string;
  'request-id'?: string;
  'max-s'?: string;
  to?: string;
  force?: boolean;
  reason?: string;
  remove?: string[];
  all?: boolean;
}

export interface CommandIo {
  clock: Clock;
  /** Where relative paths start. */
  cwd: string;
  /** The bridge's directory and the file of the queen's key: never passed to a job. */
  own?: string[];
  out(data: string | Uint8Array): void;
  err(text: string): void;
  /** The text of a file, or of stdin for `-`. */
  read(path: string): Promise<string>;
  /** For a person at a terminal. Without it, the plain lines a program reads: an agent, a pipe, a log. */
  face?: Face;
}

/**
 * How the words of the commands are shown to a person: the same words, with a mark for each state and
 * what matters less set back. Never used with `--json`.
 */
export interface Face {
  open(jobs: OpenJob[]): string;
  /** A job's state and what the bridge says of it, on one line. */
  state(state: JobState, words: string): string;
  /** How a result ended, and its summary. */
  ended(done: boolean, words: string): string;
  /** Why a command was refused, and under it what else the refusal said. */
  refused(words: string): string;
  /** A worker and all that is known of it. */
  worker(worker: WorkerView): string;
  /** A time mark, a size, what another wrote: beside the point of the line. */
  dim(text: string): string;
  /** What names the lines under it. */
  head(text: string): string;
}

/** Runs one command and returns its exit code. `argv`: the words after `--`, for `start`. */
export async function runCommand(bridge: BridgeCalls, words: string[], flags: CommandFlags, argv: string[] | null, io: CommandIo): Promise<number> {
  const [name, ...args] = words;
  const json = flags.json === true;
  try {
    const list = tools(bridge, { cwd: io.cwd, savePaths: 'any', ...(io.own === undefined ? {} : { own: io.own }) });
    const call = async <T>(tool: string, toolArgs: Record<string, unknown>): Promise<T> =>
      (await list.find((candidate) => candidate.name === tool)!.call(toolArgs)) as T;
    const show = <T>(value: T, words: (value: T) => string): number => {
      io.out(json ? `${JSON.stringify(value, null, 2)}\n` : words(value));
      return EXIT.ok;
    };
    if (name !== 'start' && argv !== null) throw usage('only start takes a command after --');
    switch (name) {
      case 'start': {
        expect(args, []);
        const started = await call<Started>('start', await startArgs(flags, argv, io));
        // To stderr: stdout is the job id and nothing else, for a script to take.
        if (!json) io.err(joinedWords(started.joined));
        if (!json && flags.agent !== undefined && flags.context === undefined) io.err('the agent works by no rules nor skills of yours: --context AGENTS.md passes them\n');
        if (!json && started.skipped !== undefined) io.err(skippedWords(started.skipped));
        if (!json && started.withheld !== undefined) io.err(`never sent, the bridge's own:\n${started.withheld.map((path) => `  ${printable(path)}\n`).join('')}`);
        if (!json && started.unmatched_exclude !== undefined) {
          io.err(`--exclude named what no folder has: ${started.unmatched_exclude.map((entry) => printable(entry)).join(', ')}\n`);
        }
        return show(started, (value) => `${value.job_id}\n`);
      }
      case 'wait': {
        expect(args, ['job']);
        return await follow(bridge, args[0]!, seconds(flags['max-s']), json, io);
      }
      case 'status': {
        expect(args, ['job']);
        return show(await call<JobView>('status', { job_id: args[0] }), (view) => viewWords(view, io.face));
      }
      case 'logs': {
        expect(args, ['job']);
        return show(await call<LogsAnswer>('logs', { job_id: args[0] }), (value) =>
          value.tail === '' ? `(nothing printed; the job is ${value.state})\n` : endLine(value.tail),
        );
      }
      case 'result': {
        expect(args, ['job']);
        return show(await call<ResultView>('result', { job_id: args[0] }), (result) => resultWords(result, io.face));
      }
      case 'get': {
        expect(args, ['job', 'file']);
        const [job_id, file] = args as [string, string];
        if (flags.to === undefined && !json) {
          io.out((await bridge.getFile(job_id, file)).bytes);
          return EXIT.ok;
        }
        const saved = await call<{ saved_to?: string }>('get_file', { job_id, name: file, ...(flags.to === undefined ? {} : { save_to: flags.to, overwrite: flags.force === true }) });
        return show(saved, (value) => `${value.saved_to}\n`);
      }
      case 'send': {
        expect(args, ['job']);
        const answer = await call<SendAnswer>('send', { job_id: args[0], text: await instructions(flags, io) });
        return show(answer, (value) => `${value.job_id}${value.restarted ? '  (its worker was gone: a new job carries on)' : ''}\n`);
      }
      case 'stop': {
        expect(args, ['job']);
        return show(await call<JobView>('stop', { job_id: args[0], ...(flags.reason === undefined ? {} : { reason: flags.reason }) }), (view) => viewWords(view, io.face));
      }
      case 'close': {
        expect(args, ['job']);
        return show(await call<JobView>('close', { job_id: args[0] }), (view) => viewWords(view, io.face));
      }
      case 'workers': {
        expect(args, []);
        const listed = await call<{ joined?: string[]; asking?: Array<{ key: string; online: boolean; accept: string }>; workers: WorkerView[] }>('workers', {});
        if (!json) io.err(joinedWords(listed.joined));
        if (!json) io.err((listed.asking ?? []).map((one) => `asks to work for you: worker ${oneLine(one.key)}${one.online ? '' : ', offline now'}. If it is the key that machine printed: ${oneLine(one.accept)}\n`).join(''));
        return show(listed, (value) =>
          io.face !== undefined ? value.workers.map((worker) => io.face!.worker(worker)).join('\n') : value.workers.map((worker) => `${oneLine(worker.summary)}\n${worker.worker_said === undefined ? '' : `  the worker says: ${oneLine(worker.worker_said)}\n`}`).join(''),
        );
      }
      case 'open': {
        expect(args, []);
        const { jobs, cut } = await bridge.open();
        // Never a short list taken for the whole one.
        if (!json && cut !== undefined) io.err(`not all of it: ${cut}\n`);
        return show({ jobs, ...(cut === undefined ? {} : { cut }) }, (value) => (value.jobs.length === 0 ? 'no job waits or runs\n' : io.face === undefined ? openWords(value.jobs) : io.face.open(value.jobs)));
      }
      case 'aside': {
        expect(args, []);
        const { remove = [], all = false } = flags;
        if (all && remove.length > 0) throw usage('aside takes --remove <id> or --all, not both');
        const removing = all || remove.length > 0;
        const entries = await (removing ? bridge.removeAside(all ? 'all' : remove) : bridge.aside());
        return show(removing ? { removed: entries } : { aside: entries }, () =>
          entries.length === 0 ? 'no entry of the journal is left aside\n' : entries.map((entry) => `${removing ? 'removed ' : ''}${asideWords(entry, io.clock.nowMs(), io.face)}\n`).join(''),
        );
      }
      default:
        throw usage(name === undefined ? 'a command is required' : `no command ${name}`);
    }
  } catch (thrown) {
    const error = asNectaryError(thrown);
    if (json) io.out(`${JSON.stringify({ error: sayError(error) }, null, 2)}\n`);
    const words = errorWords(error);
    io.err(`${json || io.face === undefined ? words : io.face.refused(words)}\n`);
    return EXIT.error;
  }
}

// ---- wait ----------------------------------------------------------------------------------------

/**
 * Follows the job until it ends, printing each change of state and each new line of the work.
 * With `--json` that goes to stderr and stdout gets one answer at the end. A node that does not
 * answer is waited for: the job goes on without it, and so does this. A job carried on by a new
 * one (its worker vanished) is followed there.
 */
async function follow(bridge: BridgeCalls, first: string, maxMs: number | null, json: boolean, io: CommandIo): Promise<number> {
  const from = io.clock.nowMs();
  const say = (text: string): void => (json ? io.err(text) : io.out(text));
  // With --json the lines go to stderr, for whoever reads the answer: plain.
  const face = json ? undefined : io.face;
  const left = (): number => (maxMs === null ? Infinity : maxMs - (io.clock.nowMs() - from));
  let saidAt = from;
  const note = (text: string): void => {
    saidAt = io.clock.nowMs();
    const mark = `[+${duration(roundSecond(saidAt - from))}]`;
    say(`${face?.dim(mark) ?? mark} ${text}\n`);
  };

  let jobId = first;
  let shown = '';
  let holder = '';
  let output = new OutputLines();
  let away = false;
  let wait = 0;
  for (;;) {
    let view: WaitAnswer;
    let logs: LogsAnswer | null = null;
    try {
      view = await bridge.wait(jobId, Math.max(0, Math.min(wait, left())));
      logs = await bridge.logs(jobId);
    } catch (thrown) {
      const error = asNectaryError(thrown);
      if (!error.retryable) throw error;
      if (!away) note(`the node does not answer (${isNodeError(error) ? `it says ${error.code}` : oneLine(error.message)}); still trying`);
      away = true;
      if (left() <= 0) return EXIT.unsettled;
      await new Promise<void>((resolve) => io.clock.after(Math.min(FOLLOW_EVERY_MS, left()), resolve));
      continue;
    }
    if (away) note('the node answers again');
    away = false;

    // Another run prints from the start: its output is not a continuation of the last one's.
    const run = `${jobId} ${view.attempts_used} ${view.worker ?? ''}`;
    if (run !== holder) output = new OutputLines();
    holder = run;
    // An ended job has printed all it will: what the last look did not have, and a line with no end.
    const lines = logs === null ? output.rest() : [...output.next(logs.tail), ...(view.settled ? output.rest() : [])];
    if (lines.length > 0) {
      saidAt = io.clock.nowMs();
      say(lines.map((line) => `  ${face?.dim('|') ?? '|'} ${line}\n`).join(''));
    }

    const state = `${run} ${view.state} ${view.reason ?? ''}`;
    if (state !== shown || io.clock.nowMs() - saidAt >= STILL_EVERY_MS) {
      const words = `${oneLine(view.summary)}${saidWords(view, ' ', face)}`.trimEnd();
      note(face === undefined ? `${view.state}: ${words}` : face.state(view.state, words));
    }
    shown = state;

    if (view.settled && view.restarted_as !== undefined) {
      note(`carried on as job ${view.restarted_as}`);
      jobId = view.restarted_as;
      wait = 0;
      continue;
    }
    if (view.settled || left() <= 0) {
      if (json) io.out(`${JSON.stringify(view, null, 2)}\n`);
      return view.settled ? exitFor(view.state) : EXIT.unsettled;
    }
    wait = FOLLOW_EVERY_MS;
  }
}

function exitFor(state: JobState): number {
  switch (state) {
    case 'done':
      return EXIT.ok;
    case 'lost':
      return EXIT.lost;
    case 'expired':
      return EXIT.expired;
    case 'cancelled':
      return EXIT.cancelled;
    case 'closed':
      return EXIT.closed;
    default:
      return EXIT.failed;
  }
}

/**
 * Turns the tails a worker reports (the end of the output, cut at the front) into the lines not
 * seen yet. Two tails are joined at their longest overlap; with none, output was missed between
 * them, and that is said rather than hidden.
 */
export class OutputLines {
  private tail = '';
  private partial = '';

  next(tail: string): string[] {
    if (tail === '' || tail === this.tail) return [];
    let overlap = Math.min(tail.length, this.tail.length);
    while (overlap > 0 && !this.tail.endsWith(tail.slice(0, overlap))) overlap -= 1;
    const lines: string[] = [];
    if (overlap === 0 && this.tail !== '') {
      lines.push(...this.rest(), '(some output was not shown)');
    }
    this.tail = tail;
    const parts = (this.partial + tail.slice(overlap)).split('\n');
    this.partial = parts.pop()!;
    return [...lines, ...parts.map(printable)];
  }

  /** A last line that never got its line end. */
  rest(): string[] {
    const line = this.partial;
    this.partial = '';
    return line === '' ? [] : [printable(line)];
  }
}

function roundSecond(ms: number): number {
  return Math.round(ms / 1000) * 1000;
}

// ---- arguments -----------------------------------------------------------------------------------

interface Started {
  job_id: string;
  joined?: string[];
  sent?: Array<{ to: string; files: number; bytes: number }>;
  skipped?: { count: number; first: string[] };
  withheld?: string[];
  unmatched_exclude?: string[];
}

const joinedWords = (joined: string[] = []): string => joined.map((one) => `new: ${one}\n`).join('');

function skippedWords({ count, first }: NonNullable<Started['skipped']>): string {
  const more = count > first.length ? `and ${count - first.length} more: ${count} in all\n` : '';
  return `not sent, being neither a file nor a folder:\n${first.map((path) => `  ${printable(path)}\n`).join('')}${more}`;
}

async function startArgs(flags: CommandFlags, argv: string[] | null, io: CommandIo): Promise<Record<string, unknown>> {
  if ((argv === null) === (flags.agent === undefined)) throw usage('start takes either --agent <cli> or -- <command>');
  let run: Record<string, unknown>;
  if (argv !== null) {
    if (argv.length === 0) throw usage('no command after --');
    run = { kind: 'command', argv };
  } else {
    const adapters = flags.agent!.split(',').filter((name) => name !== '');
    run = { kind: 'agent', adapters, instructions: await instructions(flags, io), ...(flags.model === undefined ? {} : { model: flags.model }) };
  }
  const args: Record<string, unknown> = { run };
  if (flags.exclude !== undefined && flags.file === undefined) throw usage('--exclude is for the folders passed with --file');
  const place = (value: string): { from: string; to?: string } => {
    const at = value.lastIndexOf('=');
    return at < 0 ? { from: value } : { from: value.slice(0, at), to: value.slice(at + 1) };
  };
  if (flags.file !== undefined) args.files = flags.file.map((value) => ({ ...place(value), ...(flags.exclude === undefined ? {} : { exclude: flags.exclude }) }));
  if (argv === null) args.context = (flags.context ?? []).map(place);
  else if (flags.context !== undefined) throw usage('--context is for an agent job');
  if (flags.ref !== undefined) {
    args.refs = flags.ref.map((value) => {
      try {
        return JSON.parse(value) as unknown;
      } catch {
        throw usage('--ref is not JSON');
      }
    });
  }
  if (flags.needs !== undefined) {
    try {
      args.needs = JSON.parse(flags.needs);
    } catch {
      throw usage('--needs is not JSON');
    }
  }
  if (flags.attempts !== undefined) args.attempts = Number(flags.attempts);
  if (flags['request-id'] !== undefined) args.request_id = flags['request-id'];
  return args;
}

async function instructions(flags: CommandFlags, io: CommandIo): Promise<string> {
  if (flags.instructions === undefined) throw usage('--instructions <file> is required (- for stdin)');
  const text = await io.read(flags.instructions);
  if (text.trim() === '') throw usage('the instructions are empty');
  return text;
}

function expect(args: string[], names: string[]): void {
  if (args.length === names.length) return;
  throw usage(names.length === 0 ? `unexpected ${args.join(' ')}` : `needs ${names.map((name) => `<${name}>`).join(' ')}`);
}

function seconds(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  if (value.trim() === '' || !Number.isFinite(parsed) || parsed < 0) throw usage('--max-s takes a number of seconds');
  return Math.round(parsed * 1000);
}

function usage(message: string): NectaryError {
  return new NectaryError('bad_request', `${message}; run with --help for the commands`);
}

// ---- words ---------------------------------------------------------------------------------------

function viewWords(view: JobView, face?: Face): string {
  const next = view.restarted_as === undefined ? '' : `carried on as job ${view.restarted_as}\n`;
  const first = face === undefined ? `${view.state}: ${oneLine(view.summary)}` : face.state(view.state, oneLine(view.summary));
  // Said when there is none too: an agent that worked by no rules is what its reader would not expect.
  const context = view.context === undefined ? '' : `context: ${view.context.length === 0 ? 'none' : view.context.map(printable).join(', ')}\n`;
  return `${first}\n${saidWords(view, '\n', face)}${context}${next}`;
}

/** What others wrote about the job, each named for who wrote it. */
function saidWords(view: Pick<JobView, 'worker_said' | 'node_said'>, end: string, face?: Face): string {
  const dim = (text: string): string => face?.dim(text) ?? text;
  const worker = view.worker_said === undefined ? '' : `  ${dim(`the worker says: ${oneLine(view.worker_said)}`)}${end}`;
  const node = view.node_said === undefined ? '' : `  ${dim(`the node says: ${oneLine(view.node_said)}`)}${end}`;
  return `${worker}${node}`;
}

/** One line per job: which, how it is, and the last thing it printed. */
export function openWords(jobs: OpenJob[]): string {
  return jobs.map((job) => `${job.job_id.slice(0, 8)} ${oneLine(job.summary)}${job.last_line === '' ? '' : ` | ${oneLine(job.last_line).trim().slice(0, 120)}`}\n`).join('');
}

function asideWords(entry: AsideEntry, nowMs: number, face?: Face): string {
  const since = duration(roundSecond(Math.max(0, nowMs - entry.since_ms)));
  const which = `${entry.id} job ${entry.job_id ?? '(unknown)'}, left aside ${since} ago:`;
  return `${face?.dim(which) ?? which} ${oneLine(entry.why)}`;
}

function resultWords(result: ResultView, face?: Face): string {
  const dim = (text: string): string => face?.dim(text) ?? text;
  const head = (text: string): string => face?.head(text) ?? text;
  const files = result.files.map((file) => `  ${oneLine(file.name)}  ${dim(`${file.size} bytes  ${oneLine(file.sha256).slice(0, 12)}`)}\n`).join('');
  const refs = result.refs.map((ref) => `  ${oneLine(JSON.stringify(ref))}\n`).join('');
  return [
    `${face === undefined ? oneLine(result.summary) : face.ended(result.status === 'done', oneLine(result.summary))}\n`,
    result.message.trim() === '' ? '' : `\n${endLine(result.message)}`,
    files === '' ? '' : `\n${head('Files:')}\n${files}`,
    refs === '' ? '' : `\n${head('Refs:')}\n${refs}`,
  ].join('');
}

function endLine(text: string): string {
  const safe = text.split('\n').map(printable).join('\n');
  return safe.endsWith('\n') ? safe : `${safe}\n`;
}
