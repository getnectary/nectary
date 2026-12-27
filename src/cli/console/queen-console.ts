// The queen's screen as it goes: looks again every little while, takes the keys, and asks the queen for what they say.

import type { Clock, Random } from '../../ports.ts';
import { isSettled, toBase64Url } from '../../protocol/index.ts';
import type { LendLine } from '../lend-line.ts';
import type { Depth, Style } from '../look.ts';
import { short, type Size } from '../screen.ts';
import type { Line } from './lines.ts';
import { pressed, sameJob, START, type Act, type JobRef, type Ui } from './queen-keys.ts';
import { farthestBack, queenLines } from './queen-screen.ts';
import { type JobNow, type QueenReader } from './queen-state.ts';
import type { ConsoleScreen, Host, Key } from './screen.ts';
import { clean, why } from './text.ts';

export const REFRESH_MS = 2_000;

interface Invited {
  /** Names the request: one whose answer was lost is asked for again with it, and is the same line. */
  request: string;
  line: LendLine | null;
  making: boolean;
}

export class QueenConsole implements ConsoleScreen {
  private readonly reader: QueenReader;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly depth: Depth;
  private ui: Ui = START;
  private job: JobNow | null = null;
  private readonly invited = new Map<string, Invited>();
  private lineFor: string | null = null;
  /** Those a stop went out for: another one, before the list shows it, would say nothing new. */
  private readonly stopped = new Set<string>();
  /** Of the terminal, as it was drawn last. */
  private size: Size = { width: 80, height: 24 };
  private host: Host | null = null;
  private cancel: () => void = () => undefined;

  constructor(reader: QueenReader, { clock, random, depth }: { clock: Clock; random: Random; depth: Depth }) {
    this.reader = reader;
    this.clock = clock;
    this.random = random;
    this.depth = depth;
  }

  start(host: Host): void {
    this.host = host;
    this.look();
  }

  stop(): void {
    this.host = null;
    this.cancel();
  }

  lines(size: Size): Line[] {
    this.size = size;
    const made = this.lineFor === null ? undefined : this.invited.get(this.lineFor);
    const now = this.reader.now();
    const project = now.projects.find(({ dir }) => dir === this.lineFor)?.name ?? '';
    return queenLines({ ui: this.ui, now, job: this.job, line: made?.line == null ? null : { ...made.line, project } }, size, this.depth);
  }

  key(key: Key): void {
    const now = this.reader.now();
    const { ui, act } = pressed(this.ui, key, now, this.job?.row ?? null);
    if (!sameJob(ui.picked, this.ui.picked)) this.job = null;
    // Not one line further than there is, or as many keys as went too far would do nothing on the way back.
    this.ui = ui.back === 0 ? ui : { ...ui, back: this.job === null ? 0 : Math.min(ui.back, farthestBack(this.job, now, this.size)) };
    if (act !== undefined) this.act(act);
    this.host?.changed();
  }

  /** The lines made here that nobody came by yet: to be written where they can be copied whole. */
  lent(): LendLine[] {
    const now = this.clock.nowMs();
    return [...this.invited.values()].flatMap(({ line }) => (line === null || line.until_ms <= now ? [] : [line]));
  }

  private look(): void {
    void this.reader.refresh(() => this.host?.changed());
    if (this.ui.view === 'job' && this.ui.picked !== null) void this.read(this.ui.picked);
    for (const [dir, { line }] of this.invited) if (line !== null && line.until_ms > this.clock.nowMs()) void this.meet(dir);
    this.cancel = this.clock.after(REFRESH_MS, () => this.look());
  }

  private act(act: Act): void {
    switch (act.do) {
      case 'quit':
        return this.host?.end();
      case 'open':
        return void this.read(act.job);
      case 'stop':
        return void this.end(act.job);
      case 'invite':
        this.lineFor = act.dir;
        return void this.invite(act.dir);
    }
  }

  private say(text: string, style?: Style): void {
    this.ui = { ...this.ui, said: { text: clean(text), ...(style === undefined ? {} : { style }) } };
    this.host?.changed();
  }

  private refuse(what: string, thrown: unknown): void {
    this.say(`${what}: ${why(thrown)}`, 'bad');
  }

  private async read(ref: JobRef): Promise<void> {
    try {
      const job = await this.reader.job(ref.dir, ref.id);
      // Another may have been opened meanwhile, or the same one read again since.
      if (!sameJob(this.ui.picked, ref) || (this.job !== null && this.job.row.id === ref.id && this.job.row.at_ms > job.row.at_ms)) return;
      this.job = job;
      this.host?.changed();
    } catch (thrown) {
      if (this.ui.view === 'job' && sameJob(this.ui.picked, ref)) this.refuse(`job ${short(ref.id)} cannot be read`, thrown);
    }
  }

  private async end(ref: JobRef): Promise<void> {
    const key = `${ref.dir}\0${ref.id}`;
    if (this.stopped.has(key)) return this.say(`job ${short(ref.id)} was told to stop already`, 'dim');
    this.stopped.add(key);
    this.say(`stopping job ${short(ref.id)}`, 'dim');
    try {
      const state = await this.reader.stop(ref.dir, ref.id);
      this.say(state === 'cancelled' ? `job ${short(ref.id)} is stopped` : `job ${short(ref.id)} is ${state}: ${isSettled(state) ? 'it had ended by itself' : 'it is told to stop'}`);
      await this.reader.refresh(() => this.host?.changed());
      if (this.ui.view === 'job' && sameJob(this.ui.picked, ref)) await this.read(ref);
    } catch (thrown) {
      this.stopped.delete(key);
      this.refuse(`job ${short(ref.id)} was not stopped`, thrown);
    }
  }

  private async invite(dir: string): Promise<void> {
    const before = this.invited.get(dir);
    const over = before?.line != null && before.line.until_ms <= this.clock.nowMs();
    const one: Invited = before === undefined || over ? { request: toBase64Url(this.random.bytes(16)), line: null, making: false } : before;
    this.invited.set(dir, one);
    if (one.line !== null || one.making) return;
    one.making = true;
    try {
      one.line = await this.reader.of(dir).invite(one.request);
      this.host?.changed();
    } catch (thrown) {
      this.refuse('no line for a worker', thrown);
    } finally {
      one.making = false;
    }
  }

  /** Whoever comes by a line made here is taken in while this is open: the person who made it waits to see them. */
  private async meet(dir: string): Promise<void> {
    try {
      const news = await this.reader.of(dir).calls.meet();
      if (news.length === 0) return;
      this.invited.delete(dir);
      this.say(`new: ${news.join('; ')}`, 'good');
    } catch {
      // Asked again at the next look; that the node or the service is away is said by what is read of them.
    }
  }
}
