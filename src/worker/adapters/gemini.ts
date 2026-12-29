// Google's Gemini CLI as the agent of a job: `gemini --output-format=stream-json` in the job's folder,
// instructions on stdin, one JSON event per line, follow-ups through `--resume` on the session the
// first turn reported. Checked against @google/gemini-cli 0.74.1. "Source" below is what that
// package carries, by the names of the files it was bundled from.
//
// Unattended it runs every tool without asking (`--approval-mode=yolo`): only for queens whose policy
// allows any command. It has a flag to allow some, `--allowed-tools`, which would be a promise it does
// not keep: it reads a .env among the job's inputs, and a BASH_ENV in there ran a script of the input's
// before the first command allowed. The flag is also to go in its 1.0.
//
// Kept out of the worker's own setup: extensions and MCP servers. What stays in, since it lives where
// the login does (~/.gemini) and no flag leaves it out: settings.json with its hooks, GEMINI.md,
// skills, commands, agents, policies and .env. A worker who wants none of it logs in under another
// folder and names it in GEMINI_CLI_HOME. A GEMINI.md and a .env among the job's inputs are read too.

import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Claimed, RunOutcome } from '../runner.ts';
import { splitEnv, type AgentAdapter, type AgentTurn, type Contained } from './adapter.ts';
import { failureReason, hint, JsonLinesReader, mustAllowAnyCommand, text, withNote, type FailureWords } from './json-lines.ts';

export interface GeminiAdapterOptions {
  /** The CLI to run. Default `gemini`, found on PATH. */
  bin?: string;
  /** The worker's HOME, where the CLI keeps its login and sessions (`.gemini`). */
  home: string;
  /** Variables the worker adds, e.g. `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, `GEMINI_CLI_HOME`. */
  env?: Record<string, string>;
  /** The models it serves this way, the default first. Default: any, and the CLI's own default. */
  models?: string[];
}

/** Where the CLI goes with a key when no base URL is given (source: @google/genai). */
const PROVIDER = 'https://generativelanguage.googleapis.com';

const FLAGS = [
  '--output-format=stream-json',
  '--approval-mode=yolo',
  // In a folder nobody has trusted it ends with code 55. The flag and not GEMINI_CLI_TRUST_WORKSPACE:
  // that one counts from the start, and the hooks of a .gemini/settings.json among the inputs run.
  '--skip-trust',
  // The word its reference gives for "no extension".
  '--extensions=none',
  // Only servers of these names start, and none has this one. An empty list would allow all.
  '--allowed-mcp-server-names=nectary-none',
] as const;

/**
 * Nobody is there: without NO_BROWSER a login that has run out asks on stdin, where the instructions
 * are, and opens a browser; with it the CLI ends with code 41. It updates itself only when interactive
 * (source: interactiveCli), so nothing is needed for that.
 */
const UNATTENDED = { NO_BROWSER: 'true', NO_COLOR: '1' };

/** Settings that say nothing secret. */
const PASSES = /^(GEMINI_MODEL|GEMINI_API_KEY_AUTH_MECHANISM|GOOGLE_GENAI_API_VERSION)$/;

export class GeminiAdapter implements AgentAdapter {
  readonly name = 'gemini';
  readonly models?: readonly string[];
  private readonly bin: string;
  private readonly home: string;
  private readonly extraEnv: Record<string, string>;

  constructor(options: GeminiAdapterOptions) {
    this.bin = options.bin ?? 'gemini';
    this.home = options.home;
    if (options.models !== undefined) this.models = options.models;
    this.extraEnv = { ...options.env };
  }

  command(turn: AgentTurn): string[] {
    mustAllowAnyCommand('gemini', turn.tools);
    // No --prompt: with stdin not a terminal it works unattended and takes the instructions there.
    const argv: string[] = [this.bin, ...FLAGS];
    if (turn.model !== undefined) argv.push(`--model=${turn.model}`);
    if (turn.session !== null) argv.push(`--resume=${turn.session}`);
    return argv;
  }

  /**
   * Text that begins with "/" is a command to the CLI, even here: "/init" writes a file of its own.
   * It looks at the very first character (source: isSlashCommand), so an empty line before it is
   * enough. A word like "@notes.md" still brings that file in with the text: it has no way to say no.
   */
  stdin(turn: AgentTurn): string {
    const words = withNote(turn);
    return words.startsWith('/') ? `\n${words}` : words;
  }

  env(): Record<string, string> {
    return {
      ...UNATTENDED,
      // Else a login chosen in settings.json goes before the key, and a key with a base URL is refused
      // ("Invalid auth method selected"). Not in its documentation: source, settings.ts.
      ...(this.extraEnv.GEMINI_API_KEY ? { GEMINI_CLI_AUTH_OVERRIDE: 'gemini-api-key' } : {}),
      ...this.extraEnv,
      // A sandbox set in settings.json would start the CLI again in a container of its own, with the
      // instructions as an argument.
      GEMINI_SANDBOX: 'false',
      HOME: this.home,
    };
  }

  contained(): Contained | string {
    const credential = this.extraEnv.GEMINI_API_KEY;
    if (!credential) return 'gemini uses a login of its own, which stays on this machine: give it GEMINI_API_KEY in --gemini-env';
    const { env, left } = splitEnv(this.extraEnv, PASSES, ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL']);
    return {
      provider: this.extraEnv.GOOGLE_GEMINI_BASE_URL || PROVIDER,
      credential,
      left,
      inside: ({ home, address, token }) => new GeminiAdapter({ home, env: { ...env, GEMINI_API_KEY: token, GOOGLE_GEMINI_BASE_URL: address } }),
    };
  }

  reader(): GeminiReader {
    return new GeminiReader();
  }

  /**
   * Sessions are `~/.gemini/tmp/<name of the cwd>/chats/session-<time>-<first 8 of the session>.jsonl`,
   * the whole id in the first line. What else goes by the id is as in the source, sessionOperations.ts:
   * the same for each agent the session started, whose own files are in `chats/<session>/`.
   */
  forget(session: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(session)) return;
    const root = join(this.extraEnv.GEMINI_CLI_HOME || this.home, '.gemini', 'tmp');
    for (const folder of namesIn(root)) {
      const chats = join(root, folder, 'chats');
      const file = namesIn(chats).find((name) => name.endsWith(`-${session.slice(0, 8)}.jsonl`) && isOf(join(chats, name), session));
      if (file === undefined) continue;
      const agents = namesIn(join(chats, session)).flatMap((name) => /^([A-Za-z0-9_-]+)\.jsonl$/.exec(name)?.[1] ?? []);
      for (const id of [session, ...agents]) {
        rmSync(join(root, folder, 'logs', `session-${id}.jsonl`), { force: true });
        rmSync(join(root, folder, 'tool-outputs', `session-${id}`), { recursive: true, force: true });
      }
      rmSync(join(root, folder, session), { recursive: true, force: true });
      rmSync(join(chats, session), { recursive: true, force: true });
      rmSync(join(chats, file), { force: true });
    }
  }
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

function isOf(file: string, session: string): boolean {
  try {
    return readFileSync(file, 'utf8').split('\n', 1)[0]!.includes(`"sessionId":"${session}"`);
  } catch {
    return false;
  }
}

/** The events of source nonInteractiveCli.ts and stream-json-formatter.ts, and what is used of each. */
interface GeminiEvent {
  type?: string;
  /** init */
  session_id?: string;
  model?: string;
  /** message: the assistant's comes in pieces */
  role?: string;
  content?: string;
  /** tool_use */
  tool_name?: string;
  parameters?: Record<string, unknown>;
  /** error */
  severity?: string;
  message?: string;
  /** result */
  status?: string;
  error?: { message?: string };
  stats?: Record<string, unknown>;
}

/**
 * The CLI's own words are from its source: validateNonInteractiveAuth, auth.ts, oauth2.ts,
 * googleQuotaErrors.ts. "api key not valid", "api key expired" and "unregistered callers" are the
 * provider's, and none of them was seen from the real one.
 */
const WORDS: FailureWords = {
  notLoggedIn:
    /set an auth method|invalid auth method|must specify the gemini_api_key|when using vertex ai|manual authorization is required|api key not valid|api key expired|unregistered callers|invalid authentication credentials/i,
  rateLimited: /quota|rate[ _-]?limit|too many requests|resource has been exhausted|exhausted your capacity|capacity exceeded|model_capacity_exhausted|spend(ing)? cap/i,
};

/**
 * Its code for a missing login is 41. For an error of the provider it is the HTTP status, of which a
 * process keeps the low byte: 401 comes out as 145 and 429 as 173.
 */
const NOT_LOGGED_IN_CODES = [41, 401 & 0xff];
const RATE_LIMITED_CODE = 429 & 0xff;

/** Said on stderr at every start, whatever happens next: not why a turn failed. */
const NOTICES = /^(YOLO mode is enabled\.|Warning: 256-color support|Ripgrep is not available\.|\[STARTUP\]).*(\n|$)/gm;

export class GeminiReader extends JsonLinesReader<GeminiEvent> {
  private model: string | undefined;
  private usage: Record<string, number> = {};
  private saying = '';
  private lastText = '';
  private failure = '';
  private completed = false;

  protected event(event: GeminiEvent): string {
    if (event.type === 'message') {
      // The user's is the instructions, back.
      if (event.role !== 'assistant' || typeof event.content !== 'string') return '';
      this.saying += event.content;
      return event.content;
    }
    return this.endOfText() + this.other(event);
  }

  private other(event: GeminiEvent): string {
    switch (event.type) {
      case 'init':
        this.session = event.session_id ?? null;
        this.model = event.model;
        return `gemini started${event.model === undefined ? '' : ` (${event.model})`}\n`;
      case 'tool_use':
        return `> ${event.tool_name ?? 'tool'}${toolHint(event.parameters)}\n`;
      case 'error':
        // A warning is something the turn goes on after.
        if (event.severity === 'error') this.failed(event.message);
        return `gemini: ${event.message ?? 'error'}\n`;
      case 'result':
        this.completed = event.status === 'success';
        this.readStats(event.stats ?? {});
        if (event.error === undefined) return '';
        this.failed(event.error.message);
        return `gemini: ${event.error.message ?? 'error'}\n`;
      default:
        return '';
    }
  }

  /** What was being said is whole once anything else comes: its line is ended, and it is the last message so far. */
  private endOfText(): string {
    const said = this.saying;
    this.saying = '';
    if (said.trim() !== '') this.lastText = said.trim();
    return said === '' || said.endsWith('\n') ? '' : '\n';
  }

  private failed(message: string | undefined): void {
    this.failure += `${message ?? 'error'}\n`;
  }

  /** Totals of this turn alone, and the same for each model it went through, by name. */
  private readStats(stats: Record<string, unknown>): void {
    for (const [name, value] of Object.entries(stats)) if (isCount(value)) this.usage[name] = value;
    // The first event has the model as asked for, often "auto": what did most of the work says more.
    let most = 0;
    for (const [name, value] of Object.entries((stats.models ?? {}) as Record<string, { total_tokens?: unknown } | null>)) {
      const total = value?.total_tokens;
      if (isCount(total) && total > most) [this.model, most] = [name, total];
    }
  }

  end(code: number): RunOutcome {
    this.flush();
    this.endOfText();
    // It does not print its version.
    const claimed: Claimed = {
      adapter: 'gemini',
      ...(this.model === undefined ? {} : { model: this.model.slice(0, 128) }),
      ...(Object.keys(this.usage).length === 0 ? {} : { usage: this.usage }),
    };
    // An empty answer of the model ends as an error in the stream and still with code 0.
    if (code === 0 && this.completed) return { kind: 'exited', code, message: text(this.lastText), claimed };
    // On stderr there are also the tries it got over: the stream's own reason goes first.
    const error = this.failure.trim() || this.errors.replace(NOTICES, '').trim() || `gemini ended with code ${code} and no finished turn`;
    const reason = NOT_LOGGED_IN_CODES.includes(code) ? 'cli_not_logged_in' : code === RATE_LIMITED_CODE ? 'provider_rate_limited' : failureReason(error, WORDS);
    return { kind: 'crashed', error: text(error), reason, claimed };
  }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Names of parameters of its own tools (source: tools/definitions). */
function toolHint(parameters: Record<string, unknown> | undefined): string {
  for (const key of ['command', 'file_path', 'pattern', 'dir_path', 'query', 'url', 'prompt']) {
    const value = parameters?.[key];
    if (typeof value === 'string' && value !== '') return ` ${hint(value)}`;
  }
  return '';
}
