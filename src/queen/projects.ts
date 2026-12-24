// The projects a service holds: one bridge each, made when a command first names its folder and kept from then on.

import type { KeyId } from '../protocol/index.ts';
import type { Bridge } from '../bridge/index.ts';

export interface OpenProject {
  bridge: Bridge;
  project: KeyId;
  /** The address of the node it works through. */
  node: string;
  /** What is never passed to a job: its folder and the file of its key. */
  own: string[];
}

export interface ProjectsOptions {
  /** Makes the bridge of the project in a folder; throws, saying why, when there is none there. */
  open: (dir: string, say: (line: string) => void) => OpenProject;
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

/** A project with what its bridge said and what nobody was told of yet. */
export class HeldProject {
  readonly dir: string;
  readonly open: OpenProject;
  readonly stamp: string;
  private readonly said: string[];
  private count: () => number;
  /** Donors that joined while only a page was looking: whoever gives the work is still to be told. */
  private readonly untold: string[] = [];

  constructor(dir: string, stamp: string, open: OpenProject, said: string[], count: () => number) {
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

export class Projects {
  private readonly options: ProjectsOptions;
  private readonly held = new Map<string, HeldProject>();
  private dirs: string[];

  constructor(options: ProjectsOptions) {
    this.options = options;
    this.dirs = [...options.dirs];
  }

  /** The project of `dir`, with what was said while it was opened when it was not open yet. */
  at(dir: string): { project: HeldProject; opening: string[] } {
    const stamp = this.options.stamp(dir);
    const before = this.held.get(dir);
    if (before !== undefined && before.stamp === stamp) return { project: before, opening: [] };
    const said: string[] = [];
    let count = 0;
    const say = (line: string): void => {
      said.push(line);
      if (said.length > MAX_SAID) said.shift();
      count += 1;
      this.options.say(`${dir}: ${line}`);
    };
    const project = new HeldProject(dir, stamp, this.options.open(dir, say), said, () => count);
    this.held.set(dir, project);
    this.note([...this.dirs.filter((one) => one !== dir), dir]);
    return { project, opening: [...said] };
  }

  /** Every project it knows of, in the order they came; one that does not open is told with why. */
  all(): Array<{ dir: string; project: HeldProject } | { dir: string; error: string }> {
    return [...this.dirs].map((dir) => {
      try {
        return { dir, project: this.at(dir).project };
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
