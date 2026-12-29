// Qwen Code as the agent of a job: `qwen --output-format stream-json` in the job's folder, instructions on
// stdin, one JSON event per line, follow-ups through `--resume` on the session the first turn
// reported. Checked against @qwen-code/qwen-code 0.31.1, run with no account against a scripted
// provider on 127.0.0.1; what was only read in its source says so where it is used.
//
// It runs any command without asking (`--approval-mode yolo`), with no sandbox of its own. Its
// `--allowed-tools` is no limit: with `make *` allowed it ran `make $(touch x)`, and where edits
// are let through its file tools write anywhere the worker can. Only for queens whose policy
// allows any command.
//
// `--safe-mode` keeps the worker's setup out: QWEN.md and AGENTS.md (those among the inputs too),
// rules, skills, hooks, extensions, MCP servers, subagents, permission rules and memory. What stays
// in is what lives where the login does: the providers, models and `env` of ~/.qwen/settings.json,
// and ~/.qwen/.env.
//
// No flag keeps out a `.qwen/settings.json` or an `.env` among the job's inputs: they can name
// another provider, and the CLI then sends the worker's key there. On `host` that is no more than a
// job that runs any command can do; in a container the key is not there to be sent.

import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Claimed, RunOutcome } from '../runner.ts';
import { splitEnv, type AgentAdapter, type AgentTurn, type Contained } from './adapter.ts';
import { failureReason, hint, JsonLinesReader, mustAllowAnyCommand, text, withNote, type FailureWords } from './json-lines.ts';

export interface QwenAdapterOptions {
  /** The CLI to run. Default `qwen`, found on PATH. */
  bin?: string;
  /** The worker's HOME, where the CLI keeps its login and sessions (`.qwen`). */
  home: string;
  /** Variables the worker adds, e.g. a provider of its own (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`). */
  env?: Record<string, string>;
  /** The models it serves this way, the default first. Default: any, and the CLI's own default. */
  models?: string[];
}

/**
 * Nothing scheduled holds the job open, and nothing is fetched or reported that the job did not ask
 * for. Unattended it offers the model no tool that asks a person. It looks for updates only in its
 * interactive screen, as its source has it: the variable is there in case that changes.
 * QWEN_CODE_UNATTENDED_RETRY stays unset: with it the CLI waits for a rate limit to pass for ever.
 */
const UNATTENDED = {
  QWEN_CODE_DISABLE_CRON: '1',
  QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
  QWEN_CODE_MODELS_DEV_REFRESH: 'off',
  QWEN_USAGE_STATISTICS_ENABLED: 'false',
  // A warning about yolo at every start: the policy has settled that.
  QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
};

const FLAGS = ['--output-format', 'stream-json', '--approval-mode', 'yolo', '--safe-mode'] as const;

/** Settings that say nothing secret. */
const PASSES = /^((OPENAI|QWEN)_MODEL|QWEN_CODE_(API_TIMEOUT_MS|MAX_OUTPUT_TOKENS)|QWEN_STREAM_(IDLE_TIMEOUT|MAX_LIFETIME)_MS)$/;

/** Put before a follow-up that opens with a slash: the CLI would run it as a command of its own, and `/clear` drops the session. */
const NOT_A_COMMAND = 'The next instructions, as they were given:\n\n';

export class QwenAdapter implements AgentAdapter {
  readonly name = 'qwen';
  readonly models?: readonly string[];
  private readonly bin: string;
  private readonly home: string;
  private readonly extraEnv: Record<string, string>;

  constructor(options: QwenAdapterOptions) {
    this.bin = options.bin ?? 'qwen';
    this.home = options.home;
    if (options.models !== undefined) this.models = options.models;
    this.extraEnv = { ...options.env };
  }

  command(turn: AgentTurn): string[] {
    mustAllowAnyCommand('qwen', turn.tools);
    const argv = [this.bin, ...FLAGS];
    // Said, or the login chosen in ~/.qwen/settings.json would win over the key given here.
    if (this.extraEnv.OPENAI_API_KEY) argv.push(`--auth-type=${this.wireApi()}`);
    if (turn.model !== undefined) argv.push(`--model=${turn.model}`);
    if (turn.session !== null) argv.push(`--resume=${turn.session}`);
    return argv;
  }

  /** With no prompt among its arguments the CLI reads it from stdin, where nothing is a flag. */
  stdin(turn: AgentTurn): string {
    const words = withNote(turn);
    return /^\s*\//.test(words) ? `${NOT_A_COMMAND}${words}` : words;
  }

  /** The runtime dir is said so that sessions are where `forget` looks, whatever the worker's settings have. */
  env(): Record<string, string> {
    return { ...UNATTENDED, ...this.extraEnv, HOME: this.home, QWEN_RUNTIME_DIR: this.runtimeDir() };
  }

  contained(): Contained | string {
    const { OPENAI_API_KEY: credential, OPENAI_BASE_URL: provider } = this.extraEnv;
    if (!credential || !provider) {
      return 'qwen uses a login of its own, which stays on this machine: give it OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL in --qwen-env';
    }
    // For that interface it adds a `/v1` to an address with no path, as the one in a container is.
    if (this.wireApi() !== 'openai') return '--qwen-env has OPENAI_WIRE_API=responses, whose address qwen changes in a container: leave it out if the provider takes chat completions too';
    const { env, left } = splitEnv(this.extraEnv, PASSES, ['OPENAI_API_KEY', 'OPENAI_BASE_URL']);
    return {
      provider,
      credential,
      left,
      inside: ({ home, address, token }) => new QwenAdapter({ home, env: { ...env, OPENAI_API_KEY: token, OPENAI_BASE_URL: address } }),
    };
  }

  reader(): QwenReader {
    return new QwenReader();
  }

  /**
   * A session is `~/.qwen/projects/<cwd with every other character than a letter or digit made
   * '-'>/chats/<session>.jsonl`, with files of the same name and other endings beside it. Both the
   * given and the real path are tried: the CLI may see the folder through a link.
   */
  forget(session: string, cwd: string): void {
    if (!/^[0-9A-Fa-f-]{32,36}$/.test(session)) return;
    const dirs = new Set([cwd]);
    try {
      dirs.add(realpathSync(cwd));
    } catch {
      // The folder is gone already: the given path is all there is.
    }
    for (const dir of dirs) {
      const chats = join(this.runtimeDir(), 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'), 'chats');
      let names: string[];
      try {
        names = readdirSync(chats);
      } catch {
        continue;
      }
      for (const name of names) if (name.startsWith(`${session}.`)) rmSync(join(chats, name), { recursive: true, force: true });
    }
  }

  private runtimeDir(): string {
    return join(this.home, '.qwen');
  }

  /** Which of the two OpenAI interfaces the provider speaks: the CLI's own rule (getAuthTypeFromEnv in its source). */
  private wireApi(): string {
    return this.extraEnv.OPENAI_WIRE_API?.trim().toLowerCase() === 'responses' ? 'openai-responses' : 'openai';
  }
}

/** The parts of the stream this reader uses, as the CLI printed them. Anything else in a line is ignored. */
interface QwenEvent {
  type?: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  qwen_code_version?: string;
  /** Set on what a subagent says. */
  parent_tool_use_id?: string | null;
  message?: { content?: Array<{ type?: string; text?: string; name?: string; input?: Record<string, unknown> }> };
  is_error?: boolean;
  /** Why the turn ended: `completed`, or another word for one cut short (its docs/features/headless.md). */
  terminal_reason?: string;
  result?: string;
  error?: { message?: string };
  usage?: Record<string, unknown>;
  num_turns?: number;
  duration_api_ms?: number;
}

/**
 * Seen: "No auth type is selected", "[API Error: 401 …]", "[API Error: 429 …]" and "HTTP 429: …".
 * From the source only: the missing key, the expired logins, the end of the free Qwen login, and
 * the provider's words for a used-up quota.
 */
const WORDS: FailureWords = {
  notLoggedIn: /no auth type is selected|missing api key|API Error: 401|HTTP 401|invalid[ _]api[ _]key|incorrect api key|credentials (have )?expired|credentials are no longer valid|OAuth free tier has been discontinued/i,
  rateLimited: /API Error: (429|529)|HTTP (429|529)|rate[ _-]?limit|too many requests|throttling|quota/i,
};

/** Printed at every start with `--safe-mode`: it says nothing of this job. */
const BANNER = /^\u26a0 SAFE MODE .*(\n|$)/gm;

export class QwenReader extends JsonLinesReader<QwenEvent> {
  private version: string | undefined;
  private model: string | undefined;
  private lastText = '';
  private result: QwenEvent | null = null;

  override stderr(piece: string): string {
    return super.stderr(piece.replace(BANNER, ''));
  }

  protected event(event: QwenEvent): string {
    switch (event.type) {
      case 'system':
        // Others are tries again (`retry`), which stderr tells in words, with the reason.
        if (event.subtype !== 'init') return '';
        // Not from a `result` alone: a turn that never started names a session that is not kept.
        this.session = event.session_id ?? null;
        this.model = event.model;
        this.version = event.qwen_code_version;
        return `qwen ${this.version ?? ''} started${this.model === undefined ? '' : ` (${this.model})`}\n`;
      case 'assistant':
        return (event.message?.content ?? []).map((part) => this.part(part, event.parent_tool_use_id != null)).join('');
      case 'result':
        this.result = event;
        if (event.is_error === true) {
          const message = event.error?.message ?? event.subtype ?? 'error';
          // Some it has said on stderr already, in the same words.
          return this.errors.includes(message) ? '' : `qwen: ${message}\n`;
        }
        // Cut at the token limit, say, or refused by the model: the CLI still calls it a success.
        return event.terminal_reason === undefined || event.terminal_reason === 'completed' ? '' : `qwen: ended early: ${event.terminal_reason}\n`;
      default:
        return '';
    }
  }

  private part(part: { type?: string; text?: string; name?: string; input?: Record<string, unknown> }, subagent: boolean): string {
    if (part.type === 'tool_use') return `> ${part.name ?? 'tool'}${inputHint(part.input)}\n`;
    const said = part.type === 'text' && typeof part.text === 'string' ? part.text.trim() : '';
    // The provider's error comes first as if the model had said it, then as the end of the turn.
    if (said === '' || said.startsWith('[API Error:')) return '';
    // The model answered: what went wrong before this was got over.
    this.errors = '';
    if (!subagent) this.lastText = said;
    return `${said}\n`;
  }

  end(code: number): RunOutcome {
    this.flush();
    const { result } = this;
    const claimed = this.claimed();
    if (code === 0 && result?.subtype === 'success' && result.is_error !== true) {
      return { kind: 'exited', code, message: text(result.result?.trim() || this.lastText), claimed };
    }
    const error = result?.error?.message?.trim() || this.errors.trim() || `qwen ended with code ${code} and no finished turn`;
    return { kind: 'crashed', error: text(error), reason: failureReason(error, WORDS), claimed };
  }

  private claimed(): Claimed {
    const claimed: Claimed = { adapter: 'qwen' };
    if (this.version !== undefined) claimed.cli_version = this.version.slice(0, 64);
    if (this.model !== undefined) claimed.model = this.model.slice(0, 128);
    const usage: Record<string, number> = {};
    // Of a follow-up, the tokens are the whole session's so far.
    for (const [name, value] of Object.entries({ ...this.result?.usage, duration_api_ms: this.result?.duration_api_ms, turns: this.result?.num_turns })) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) usage[name] = value;
    }
    if (Object.keys(usage).length > 0) claimed.usage = usage;
    return claimed;
  }
}

/** What a tool works on: a command, a path, a pattern, or what a subagent is for. */
function inputHint(input: Record<string, unknown> | undefined): string {
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'description']) {
    const value = input?.[key];
    if (typeof value === 'string' && value.trim() !== '') return ` ${hint(value)}`;
  }
  return '';
}
