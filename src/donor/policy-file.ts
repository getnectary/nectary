// The policy as a file its owner edits while the donor runs. Read whole at each look rather than
// watched: it is small, and that holds with editors that replace the file and on any disk.
//
// A file that is not a policy this donor can keep changes nothing: the donor goes on with the
// last good one and says why, once for each content.

import type { Policy } from './policy.ts';

export interface PolicyFileOptions {
  /** How the file is named in what is said about it. */
  name: string;
  /** The file's text; throws when it cannot be read. */
  read: () => string;
  /** The policy in that text; throws with the reason when it is not one this donor can keep. */
  parse: (text: string) => Policy;
  /** Told of each reload and each refusal, one line. */
  say: (line: string) => void;
}

export class PolicyFile {
  private readonly options: PolicyFileOptions;
  private policy: Policy;
  /** What the last look found, so an unchanged file, good or bad, is said and parsed once. */
  private seen: string;

  /** Throws when the file does not hold a policy at start: there is no earlier one to go on with. */
  constructor(options: PolicyFileOptions) {
    this.options = options;
    const text = options.read();
    this.policy = options.parse(text);
    this.seen = `text ${text}`;
  }

  get current(): Policy {
    return this.policy;
  }

  /** The new policy when the file changed to a good one since the last look; else null. */
  poll(): Policy | null {
    const { name, read, parse, say } = this.options;
    const refuse = (problem: string): null => {
      say(`${name}: ${problem}; still using the previous policy`);
      return null;
    };
    let text: string;
    try {
      text = read();
    } catch (thrown) {
      const problem = messageOf(thrown);
      if (this.seen === `error ${problem}`) return null;
      this.seen = `error ${problem}`;
      return refuse(problem);
    }
    if (this.seen === `text ${text}`) return null;
    this.seen = `text ${text}`;
    let next: Policy;
    try {
      next = parse(text);
    } catch (thrown) {
      return refuse(messageOf(thrown));
    }
    const cache = next.cache_bytes !== this.policy.cache_bytes ? ' (cache_bytes changes at the next start)' : '';
    this.policy = next;
    say(`${name}: policy reloaded${cache}`);
    return next;
  }
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}
