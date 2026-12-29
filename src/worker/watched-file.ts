// A file its owner edits while a program runs. Read whole at each look rather than watched: it is
// small, and that holds with editors that replace the file and on any disk.
//
// A file whose content is not good changes nothing: the program goes on with the last good one and
// says why, once for each content.

export interface WatchedFileOptions<T> {
  /** How the file is named in what is said about it. */
  name: string;
  /** What the file holds, in a word or two: "policy". */
  what: string;
  /** The file's text; throws when it cannot be read. */
  read: () => string;
  /** The value in that text; throws with the reason when it is not a good one. */
  parse: (text: string) => T;
  /** Told of each reload and each refusal, one line. */
  say: (line: string) => void;
  /** Added to what is said of a reload. */
  note?: (next: T, before: T) => string;
}

export class WatchedFile<T> {
  private readonly options: WatchedFileOptions<T>;
  private value: T;
  /** What the last look found, so an unchanged file, good or bad, is said and parsed once. */
  private seen: string;

  /** Throws when the file is not good at start: there is no earlier value to go on with. */
  constructor(options: WatchedFileOptions<T>) {
    this.options = options;
    const text = options.read();
    this.value = options.parse(text);
    this.seen = `text ${text}`;
  }

  get current(): T {
    return this.value;
  }

  /** The new value when the file changed to a good one since the last look; else null. */
  poll(): T | null {
    const { name, what, read, parse, say, note } = this.options;
    const refuse = (problem: string): null => {
      say(`${name}: ${problem}; still using the previous ${what}`);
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
    let next: T;
    try {
      next = parse(text);
    } catch (thrown) {
      return refuse(messageOf(thrown));
    }
    const said = note?.(next, this.value) ?? '';
    this.value = next;
    say(`${name}: ${what} reloaded${said}`);
    return next;
  }
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}
