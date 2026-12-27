// The way in to the terminal's second screen and the way out of it. Whatever ends a screen, a fault or a signal too,
// goes out by here: the first screen as it was, the cursor seen, the keys as the shell reads them.

export interface Output {
  write(text: string): unknown;
}

export interface Input {
  isRaw?: boolean | undefined;
  setRawMode?(on: boolean): unknown;
}

/** Second screen, no cursor, and no wrapping: a character at the edge that is wider than thought is cut, not moved. */
export const ENTER = '\x1b[?1049h\x1b[H\x1b[2J\x1b[?25l\x1b[?7l';
export const LEAVE = '\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l';

export class HeldTerminal {
  private readonly output: Output;
  private readonly input: Input;
  private raw: boolean | null = null;

  constructor(output: Output, input: Input) {
    this.output = output;
    this.input = input;
  }

  take(): void {
    if (this.raw !== null) return;
    this.raw = this.input.isRaw === true;
    this.output.write(ENTER);
  }

  /** Safe to call again, and before `take`: it gives back once what was taken. */
  giveBack(): void {
    if (this.raw === null) return;
    const { raw } = this;
    this.raw = null;
    try {
      this.input.setRawMode?.(raw);
    } catch {
      // The terminal itself is gone: what is left to do is what follows, and that may not matter either.
    }
    this.output.write(LEAVE);
  }
}
