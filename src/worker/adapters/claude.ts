// Claude Code as the agent of a job: `claude -p` in the job's folder, instructions on stdin, output as stream
// JSON (one event per line), follow-ups through `--resume` on the session the first turn reported.
//
// The CLI logs in as the worker: it reads its login from the worker's own HOME (or the keychain),
// in place. Nothing of it is copied into the job's folder, and the job's out/ is all that leaves.
//
// The worker's own setup must not shape the work: their CLAUDE.md, settings, hooks, MCP servers,
// plugins and skills stay out (`--safe-mode`, no setting sources, only built-in MCP). An empty
// CLAUDE_CONFIG_DIR would also keep them out, but on macOS the login lives in the keychain under
// a name tied to the config dir, so the agent would find no login. A worker that logs in under
// another config dir names it with `configDir`; the same flags keep that dir's setup out.

import { realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { MAX_TEXT_CHARS } from '../../protocol/index.ts';
import type { Claimed, FailedReason, RunOutcome } from '../runner.ts';
import { splitEnv, type AgentAdapter, type AgentReader, type AgentTurn, type Contained, type ContainedLogin, type InsideContainer } from './adapter.ts';

export interface ClaudeAdapterOptions {
  /** The CLI to run. Default `claude`, found on PATH. */
  bin?: string;
  /** The worker's HOME, where the CLI keeps its login and settings. */
  home: string;
  /** CLAUDE_CONFIG_DIR of the login to use, absolute. Default: the CLI's own, `~/.claude`. */
  configDir?: string;
  /**
   * What the agent may do without asking, as `--permission-mode`. Nobody can answer a prompt, so
   * what is not allowed is refused. Default `acceptEdits`: it edits files in the job's folder; it
   * runs no command unless the worker says `bypassPermissions`.
   */
  permissionMode?: 'acceptEdits' | 'bypassPermissions' | 'default' | 'plan';
  /**
   * Variables the worker adds for the CLI, e.g. another provider behind the same CLI
   * (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL`). Read with `parseClaudeEnv`.
   * The agent can read them (a command it runs sees them): for trusted queens only.
   */
  env?: Record<string, string>;
  /** The models it serves this way, the default first. Default: any, and the CLI's own default. */
  models?: string[];
}

const PROVIDER = 'https://api.anthropic.com';
const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
/** A subscription's long-lived token, as `claude setup-token` gives it. */
const LOGIN = 'CLAUDE_CODE_OAUTH_TOKEN';
/** Another way to the provider, with a credential the proxy does not know how to add. */
const OTHER_WAYS = ['ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
/** Settings that say nothing secret. */
const PASSES = /^(ANTHROPIC_(MODEL|SMALL_FAST_MODEL|DEFAULT_[A-Z]+_MODEL)|API_TIMEOUT_MS|CLAUDE_CODE_(MAX_OUTPUT_TOKENS|SUBAGENT_MODEL|EFFORT_LEVEL|DISABLE_[A-Z_]+))$/;

/** Set by the runner or tied to where the CLI keeps its login and sessions: not the worker's to change. */
const RESERVED_ENV = ['HOME', 'PATH', 'TMPDIR', 'CLAUDE_CONFIG_DIR', 'KIMI_CODE_HOME', 'QWEN_HOME', 'QWEN_RUNTIME_DIR'];

/**
 * The worker's env file for an agent CLI, whichever it is: `NAME=value` lines; blank lines and `#` comments skipped;
 * `export ` and one pair of surrounding quotes allowed. Errors name the line, never the value.
 */
export function parseClaudeEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const at = `line ${index + 1}`;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match === null) throw new Error(`${at}: not NAME=value`);
    const [, name, rest] = match as unknown as [string, string, string];
    if (RESERVED_ENV.includes(name)) throw new Error(`${at}: ${name} is set by the worker itself, not by this file`);
    if (Object.hasOwn(env, name)) throw new Error(`${at}: ${name} is given twice`);
    const quoted = /^(["'])(.*)\1$/.exec(rest);
    env[name] = quoted === null ? rest : quoted[2]!;
    // From a job's folder, where the CLI starts, it would be a folder that the job brought.
    if (name === 'CODEX_HOME' && !isAbsolute(env[name])) throw new Error(`${at}: CODEX_HOME must be a whole path, from /`);
  });
  return env;
}

/** Said to every agent: where the deliverable goes, and that nobody will answer a question. */
export const CLAUDE_SYSTEM_NOTE =
  'You are working on a job for someone who is not here to answer. Work only in the current folder. ' +
  'Put everything you deliver in ./out/ (create it if needed); your last message is the summary they read.';

/**
 * Keeps the worker's and any input's configuration out of the agent. An empty `--setting-sources`
 * loads no user, project or local settings file: a job input that carries `.claude/settings.json`
 * cannot grant itself permissions either.
 */
export const CLAUDE_ISOLATION_FLAGS = ['--safe-mode', '--setting-sources', '', '--strict-mcp-config'] as const;
const ISOLATION: readonly string[] = CLAUDE_ISOLATION_FLAGS;

/** The note, plus what the agent may run, so it does not spend turns on commands that are refused. */
export function noteFor(tools: string[], permissionMode: string): string {
  if (permissionMode === 'bypassPermissions') return CLAUDE_SYSTEM_NOTE;
  if (tools.length === 0) return `${CLAUDE_SYSTEM_NOTE} You cannot run commands here: any command is refused.`;
  return `${CLAUDE_SYSTEM_NOTE} The only commands you may run are those these rules allow: ${tools.join(', ')}. Any other command is refused.`;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly name = 'claude';
  readonly models?: readonly string[];
  private readonly bin: string;
  private readonly home: string;
  private readonly configDir: string | null;
  private readonly permissionMode: NonNullable<ClaudeAdapterOptions['permissionMode']>;
  private readonly extraEnv: Record<string, string>;

  constructor(options: ClaudeAdapterOptions) {
    this.bin = options.bin ?? 'claude';
    this.home = options.home;
    if (options.models !== undefined) this.models = options.models;
    this.configDir = options.configDir ?? null;
    this.permissionMode = options.permissionMode ?? 'acceptEdits';
    this.extraEnv = { ...options.env };
  }

  command(turn: AgentTurn): string[] {
    const argv = [
      this.bin,
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', this.permissionMode,
      '--append-system-prompt', noteFor(turn.tools ?? [], this.permissionMode),
      ...ISOLATION,
    ];
    // One argument, rules joined by commas: the CLI reads the list up to the next flag.
    if (turn.tools !== undefined && turn.tools.length > 0) argv.push('--allowedTools', turn.tools.join(','));
    if (turn.model !== undefined) argv.push('--model', turn.model);
    if (turn.session !== null) argv.push('--resume', turn.session);
    return argv;
  }

  env(): Record<string, string> {
    return { ...this.extraEnv, HOME: this.home, ...(this.configDir === null ? {} : { CLAUDE_CONFIG_DIR: this.configDir }) };
  }

  contained(): Contained | ContainedLogin | string {
    const keys = [...KEYS, LOGIN].filter((name) => (this.extraEnv[name] ?? '') !== '');
    if (keys.length === 0) {
      return `claude uses a login of its own, which stays on this machine: give it ${KEYS.join(' or ')} in --claude-env, or ${LOGIN} from "claude setup-token"`;
    }
    if (keys.length > 1) return `--claude-env has ${keys.join(' and ')} both: keep one`;
    const other = OTHER_WAYS.find((name) => this.extraEnv[name] !== undefined);
    if (other !== undefined) return `--claude-env has ${other}, which cannot be kept outside a container`;
    const key = keys[0]!;
    if (key === LOGIN) {
      if (this.extraEnv.ANTHROPIC_BASE_URL !== undefined) return `--claude-env has ${LOGIN}, which is for Anthropic only, and ANTHROPIC_BASE_URL: keep one`;
      const { env, left } = splitEnv(this.extraEnv, PASSES, [LOGIN]);
      return {
        secrets: { [LOGIN]: this.extraEnv[LOGIN]! },
        hosts: [new URL(PROVIDER).hostname],
        left,
        inside: ({ home }: Pick<InsideContainer, 'home'>) => new ClaudeAdapter({ home, permissionMode: this.permissionMode, env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...env } }),
      };
    }
    const { env, left } = splitEnv(this.extraEnv, PASSES, [key, 'ANTHROPIC_BASE_URL']);
    return {
      provider: this.extraEnv.ANTHROPIC_BASE_URL ?? PROVIDER,
      credential: this.extraEnv[key]!,
      left,
      inside: ({ home, address, token }: InsideContainer) =>
        new ClaudeAdapter({
          home,
          permissionMode: this.permissionMode,
          env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...env, ANTHROPIC_BASE_URL: address, [key]: token },
        }),
    };
  }

  reader(): ClaudeReader {
    return new ClaudeReader();
  }

  /**
   * The CLI keeps each session as `<config dir>/projects/<cwd with every other character than a
   * letter or digit made '-'>/<session>.jsonl`. Both the given and the real path are tried: the
   * CLI may see the folder through a link (macOS /var is /private/var).
   */
  forget(session: string, cwd: string): void {
    if (!/^[A-Za-z0-9-]{1,128}$/.test(session)) return;
    const dirs = new Set([cwd]);
    try {
      dirs.add(realpathSync(cwd));
    } catch {
      // The folder is gone already: the given path is all there is.
    }
    for (const dir of dirs) rmSync(claudeSessionFile(this.configDir ?? join(this.home, '.claude'), dir, session), { force: true });
  }
}

/** Where the CLI keeps the transcript of a session run in `cwd`. */
export function claudeSessionFile(configDir: string, cwd: string, session: string): string {
  return join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${session}.jsonl`);
}

/** The parts of the stream this reader uses. Anything else in a line is ignored. */
interface StreamEvent {
  type?: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  claude_code_version?: string;
  message?: { content?: Array<{ type?: string; text?: string; name?: string; input?: Record<string, unknown> }> };
  is_error?: boolean;
  result?: string;
  usage?: Record<string, unknown>;
  total_cost_usd?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  num_turns?: number;
}

const ERROR_TAIL = 4_000;

/** Phrases the CLI and the API use. Checked against the error text, in this order. */
const NOT_LOGGED_IN = /not logged in|please run \/login|invalid api key|authentication_error|oauth token (has )?expired/i;
const RATE_LIMITED = /usage limit|rate[ _-]?limit|hit your ([\w-]+ )?limit|limit reached|too many requests/i;

export class ClaudeReader implements AgentReader {
  session: string | null = null;
  private model: string | undefined;
  private version: string | undefined;
  private buffer = '';
  private result: StreamEvent | null = null;
  private errors = '';
  private lastText = '';

  stdout(text: string): string {
    this.buffer += text;
    let shown = '';
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      shown += this.line(line);
    }
    return shown;
  }

  stderr(text: string): string {
    this.errors = (this.errors + text).slice(-ERROR_TAIL);
    return text;
  }

  end(code: number): RunOutcome {
    if (this.buffer.trim() !== '') this.line(this.buffer);
    this.buffer = '';
    const claimed = this.claimed();
    const result = this.result;
    if (result !== null && result.subtype === 'success' && result.is_error !== true) {
      return { kind: 'exited', code, message: (result.result ?? this.lastText).slice(-MAX_TEXT_CHARS), claimed };
    }
    const said = [result?.result, result?.subtype !== undefined && result.subtype !== 'success' ? result.subtype : undefined, this.errors]
      .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
      .join('\n')
      .trim();
    const error = said === '' ? `claude ended with code ${code} and no result` : said;
    return { kind: 'crashed', error: error.slice(-MAX_TEXT_CHARS), reason: reasonFor(error), claimed };
  }

  /** One line of the stream; returns what a person watching should see of it. */
  private line(line: string): string {
    if (line.trim() === '') return '';
    let event: StreamEvent;
    try {
      event = JSON.parse(line) as StreamEvent;
    } catch {
      // Not an event: the CLI printed something of its own. Show it as it is.
      this.errors = (this.errors + line + '\n').slice(-ERROR_TAIL);
      return `${line}\n`;
    }
    if (typeof event.session_id === 'string' && event.session_id !== '') this.session = event.session_id;
    switch (event.type) {
      case 'system':
        if (event.subtype === 'init') {
          this.model = event.model ?? this.model;
          this.version = event.claude_code_version ?? this.version;
          const who = ['claude', this.version].filter((part) => part !== undefined).join(' ');
          return `${who} started${this.model === undefined ? '' : ` (${this.model})`}\n`;
        }
        return '';
      case 'assistant':
        return (event.message?.content ?? [])
          .map((part) => {
            if (part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
              this.lastText = part.text;
              return `${part.text.trim()}\n`;
            }
            if (part.type === 'tool_use') return `> ${part.name ?? 'tool'}${toolHint(part.input)}\n`;
            return '';
          })
          .join('');
      case 'result':
        this.result = event;
        return event.is_error === true || event.subtype !== 'success' ? `claude: ${event.result ?? event.subtype ?? 'error'}\n` : '';
      default:
        return '';
    }
  }

  private claimed(): Claimed {
    const claimed: Claimed = { adapter: 'claude' };
    if (this.version !== undefined) claimed.cli_version = this.version.slice(0, 64);
    if (this.model !== undefined) claimed.model = this.model.slice(0, 128);
    const usage: Record<string, number> = {};
    for (const [name, value] of Object.entries(this.result?.usage ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) usage[name] = value;
    }
    const extra = {
      cost_usd: this.result?.total_cost_usd,
      duration_api_ms: this.result?.duration_api_ms,
      turns: this.result?.num_turns,
    };
    for (const [name, value] of Object.entries(extra)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) usage[name] = value;
    }
    if (Object.keys(usage).length > 0) claimed.usage = usage;
    return claimed;
  }
}

function reasonFor(error: string): FailedReason {
  if (NOT_LOGGED_IN.test(error)) return 'cli_not_logged_in';
  if (RATE_LIMITED.test(error)) return 'provider_rate_limited';
  return 'agent_crashed';
}

/** A short hint of what a tool works on: a path, a command, a pattern. */
function toolHint(input: Record<string, unknown> | undefined): string {
  if (input === undefined) return '';
  for (const key of ['file_path', 'path', 'command', 'pattern', 'url']) {
    const value = input[key];
    if (typeof value === 'string' && value !== '') return ` ${value.length > 120 ? `${value.slice(0, 117)}...` : value}`;
  }
  return '';
}
