// The worker's screen as it goes: looks again every little while, takes the keys, and has a job let when its owner says
// so. It only looks: the worker goes on with or without it.

import type { Clock } from '../../ports.ts';
import { NectaryError } from '../../protocol/index.ts';
import type { Leave } from '../approvals.ts';
import type { Depth, Style } from '../look.ts';
import { short, type Size } from '../screen.ts';
import type { Line } from './lines.ts';
import type { ConsoleScreen, Host, Key } from './screen.ts';
import { clean, why } from './text.ts';
import { openAsk, pressed, START, type Act, type Ui } from './worker-keys.ts';
import { held, workerLines } from './worker-screen.ts';
import type { AskRow, WorkerReader } from './worker-state.ts';

export const REFRESH_MS = 2_000;

export class WorkerConsole implements ConsoleScreen {
  private readonly reader: WorkerReader;
  private readonly clock: Clock;
  private readonly depth: Depth;
  private ui: Ui = START;
  /** Those whose end has been on the screen, by the mark of what they ask. */
  private readonly read = new Set<string>();
  /** Those a yes is on its way for: another one, before the first is answered, would say nothing new. */
  private readonly letting = new Set<string>();
  /** Of the terminal, as it was drawn last. */
  private size: Size = { width: 80, height: 24 };
  private host: Host | null = null;
  private cancel: () => void = () => undefined;

  constructor(reader: WorkerReader, { clock, depth }: { clock: Clock; depth: Depth }) {
    this.reader = reader;
    this.clock = clock;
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
    const now = this.reader.now();
    const ask = this.ui.view === 'ask' ? openAsk(this.ui, now) : null;
    if (ask !== null && held(this.ui, now, size).end) this.read.add(ask.mark);
    return workerLines({ ui: this.ui, now, whole: this.isRead(ask) }, size, this.depth);
  }

  key(key: Key): void {
    const now = this.reader.now();
    const { page } = held(this.ui, now, this.size);
    const { ui, act } = pressed(this.ui, key, now, { whole: this.isRead(openAsk(this.ui, now)), page });
    // Not one line further than there is, or as many keys as went too far would do nothing on the way back.
    const { back, down } = held(ui, now, this.size);
    this.ui = { ...ui, back, down };
    if (act !== undefined) this.act(act);
    this.host?.changed();
  }

  private isRead(ask: AskRow | null): boolean {
    return ask !== null && this.read.has(ask.mark);
  }

  private look(): void {
    void this.reader.refresh().then(() => this.host?.changed());
    this.cancel = this.clock.after(REFRESH_MS, () => this.look());
  }

  private act(act: Act): void {
    if (act.do === 'quit') return this.host?.end();
    void this.allow(act.ask, act.how);
  }

  private say(text: string, style?: Style): void {
    this.ui = { ...this.ui, said: { text: clean(text), ...(style === undefined ? {} : { style }) } };
    this.host?.changed();
  }

  private async allow(ask: AskRow, how: Leave): Promise<void> {
    const job = `job ${short(ask.job_id)}`;
    if (this.letting.has(ask.mark)) return this.say(`yes was said to ${job} already`, 'dim');
    this.letting.add(ask.mark);
    this.say(`letting ${job}`, 'dim');
    try {
      await this.reader.allow(ask, how);
      // It waits no more: there is nothing left to read of it.
      if (this.ui.view === 'ask' && this.ui.picked?.id === ask.mark) this.ui = { ...this.ui, view: 'all', asking: null, down: 0 };
      this.say(how === 'once' ? `${job} may ${ask.asks_to}: that job alone` : `every job of ${ask.of} may ${ask.always}, from now on`, 'good');
    } catch (thrown) {
      // One that got no answer may have been taken all the same; said again, it is the same yes.
      const lost = thrown instanceof NectaryError && thrown.code === 'unavailable';
      this.say(`${lost ? `whether ${job} was let is not known` : `${job} was not let`}: ${why(thrown)}`, 'bad');
    } finally {
      this.letting.delete(ask.mark);
    }
  }
}
