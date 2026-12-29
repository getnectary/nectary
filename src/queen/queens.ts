// The queens a service holds: one bridge each, made when a command first names its folder and kept from then on.

import type { KeyId } from '../protocol/index.ts';
import type { Bridge } from '../bridge/index.ts';

export interface OpenQueen {
  bridge: Bridge;
  queen: KeyId;
  /** The address of the node it works through. */
  node: string;
  /** What is never passed to a job: its folder and the file of its key. */
  own: string[];
}

export interface QueensOptions {
  /** Makes the bridge of the queen in a folder; throws, saying why, when there is none there. */
  open: (dir: string, say: (line: string) => void) => OpenQueen;
  /** Changes when the bridge has to be made again: another node, or another key. */
  stamp: (dir: string) => string;
  /** Folders of before: those named by commands of another run of the service. */
  dirs: string[];
  /** Told of each change of the folders held, to have them the next time. */
  remember: (dirs: string[]) => void;
  /** Everything a bridge says, for the log of the service. */
  say: (line: string) => void;
}

/** Lines kept for calls that are still going: more than any one call makes a bridge say. */
const MAX_SAID = 200;

/** A queen with what its bridge said and what nobody was told of yet. */
export class HeldQueen {
  readonly dir: string;
  readonly open: OpenQueen;
  readonly stamp: string;
  private readonly said: string[];
  private count: () => number;
  /** Workers that joined while only a page was looking: whoever gives the work is still to be told. */
  private readonly untold: string[] = [];

  constructor(dir: string, stamp: string, open: OpenQueen, said: string[], count: () => number) {
    this.dir = dir;
    this.stamp = stamp;
    this.open = open;
    this.said = said;
    this.count = count;
  }

  /** Those who joined since, for who gives the work. */
  async meet(): Promise<string[]> {
    const news = await this.open.bridge.meet();
    return [...this.untold.splice(0), ...news];
  }

  /** Takes in those who joined since; who gives the work is told at its next `meet`. */
  async takeIn(): Promise<void> {
    this.untold.push(...(await this.open.bridge.meet()));
  }

  /** From here on: what is said until the function it answers is called. */
  listen(): () => string[] {
    const from = this.count();
    return () => {
      const missed = this.count() - from;
      return missed === 0 ? [] : this.said.slice(-missed);
    };
  }
}

export class Queens {
  private readonly options: QueensOptions;
  private readonly held = new Map<string, HeldQueen>();
  private dirs: string[];

  constructor(options: QueensOptions) {
    this.options = options;
    this.dirs = [...options.dirs];
  }

  /** The queen of `dir`, with what was said while it was opened when it was not open yet. */
  at(dir: string): { queen: HeldQueen; opening: string[] } {
    const stamp = this.options.stamp(dir);
    const before = this.held.get(dir);
    if (before !== undefined && before.stamp === stamp) return { queen: before, opening: [] };
    const said: string[] = [];
    let count = 0;
    const say = (line: string): void => {
      said.push(line);
      if (said.length > MAX_SAID) said.shift();
      count += 1;
      this.options.say(`${dir}: ${line}`);
    };
    const queen = new HeldQueen(dir, stamp, this.options.open(dir, say), said, () => count);
    this.held.set(dir, queen);
    this.note([...this.dirs.filter((one) => one !== dir), dir]);
    return { queen, opening: [...said] };
  }

  /** Every queen it knows of, in the order they came; one that does not open is told with why. */
  all(): Array<{ dir: string; queen: HeldQueen } | { dir: string; error: string }> {
    return [...this.dirs].map((dir) => {
      try {
        return { dir, queen: this.at(dir).queen };
      } catch (thrown) {
        return { dir, error: thrown instanceof Error ? thrown.message : String(thrown) };
      }
    });
  }

  private note(dirs: string[]): void {
    if (dirs.length === this.dirs.length && dirs.every((dir) => this.dirs.includes(dir))) return;
    this.dirs = dirs;
    this.options.remember(dirs);
  }
}
