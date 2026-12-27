// What the readers of CLIs that print one JSON event per line share: lines put together from
// whatever pieces the pipe gives, and the end of what the CLI said when it failed.

import { MAX_TEXT_CHARS } from '../../protocol/index.ts';
import type { FailedReason, RunOutcome } from '../runner.ts';
import type { AgentReader } from './adapter.ts';

const ERROR_TAIL = 4_000;

export interface FailureWords {
  notLoggedIn: RegExp;
  rateLimited: RegExp;
}

export abstract class JsonLinesReader<Event> implements AgentReader {
  session: string | null = null;
  protected errors = '';
  private buffer = '';

  /** One event; returns what a person watching should see of it. */
  protected abstract event(event: Event): string;
  abstract end(code: number): RunOutcome;

  stdout(text: string): string {
    this.buffer += text;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop()!;
    return lines.map((line) => this.line(line)).join('');
  }

  stderr(text: string): string {
    this.said(text);
    return text;
  }

  /** The last line, when the CLI ended without a line end. */
  protected flush(): void {
    this.line(this.buffer);
    this.buffer = '';
  }

  protected said(text: string): void {
    this.errors = (this.errors + text).slice(-ERROR_TAIL);
  }

  private line(line: string): string {
    if (line.trim() === '') return '';
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      event = null;
    }
    if (typeof event === 'object' && event !== null) return this.event(event as Event);
    // Not an event: the CLI printed something of its own. Show it as it is.
    this.said(`${line}\n`);
    return `${line}\n`;
  }
}

export function failureReason(error: string, words: FailureWords): FailedReason {
  if (words.notLoggedIn.test(error)) return 'cli_not_logged_in';
  if (words.rateLimited.test(error)) return 'provider_rate_limited';
  return 'agent_crashed';
}

export function text(value: string): string {
  return value.slice(-MAX_TEXT_CHARS);
}

/** One line of at most 120 characters, to say what a tool works on. */
export function hint(value: string): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

/** Said to a worker whose CLI takes no system prompt of ours: put before the first instructions. */
export const WORKER_NOTE =
  'You are working on a job for someone who is not here to answer. Work only in the current folder. ' +
  'Put everything you deliver in ./out/ (create it if needed); your last message is the summary they read.';

/** The turn's words for such a CLI: the note opens the session, a follow-up is already in it. */
export function withNote(turn: { instructions: string; session: string | null }): string {
  return turn.session === null ? `${WORKER_NOTE}\n\n${turn.instructions}` : turn.instructions;
}

/**
 * For a CLI that runs any command once it works unattended: it goes ahead only where the donor
 * allows every command, as the rule `Bash` with nothing in parentheses. A narrower rule would be a
 * promise the CLI does not keep.
 */
export const ANY_COMMAND = 'Bash';

export function mustAllowAnyCommand(cli: string, tools: string[] | undefined): void {
  if (tools?.includes(ANY_COMMAND) === true) return;
  throw new Error(`${cli} cannot be limited to some commands, and this worker does not allow every one ("${ANY_COMMAND}" in agent_tools)`);
}
