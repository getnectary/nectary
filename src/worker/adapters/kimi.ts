// Kimi Code as the agent of a job: `kimi --prompt=… --output-format stream-json` in the job's folder, one
// JSON event per line, follow-ups through `--session` on the session the first turn reported.
// Checked against Kimi Code 2.8.1.
//
// In prompt mode it runs every tool without asking, and 2.8.1 has no flag or variable to limit
// commands, nor a sandbox of its own: only for queens whose policy allows any command.
//
// What stays in from the worker's own setup, since it lives where the login does (~/.kimi-code):
// config.toml with its hooks and deny rules, mcp.json, plugins, SYSTEM.md and AGENTS.md. Skills
// are kept out. An AGENTS.md among the job's inputs is read too.

import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Claimed, RunOutcome } from '../runner.ts';
import { splitEnv, type AgentAdapter, type AgentTurn, type Contained } from './adapter.ts';
import { failureReason, hint, JsonLinesReader, mustAllowAnyCommand, text, withNote, type FailureWords } from './json-lines.ts';

export interface KimiAdapterOptions {
  /** The CLI to run. Default `kimi`, found on PATH. */
  bin?: string;
  /** The worker's HOME, where the CLI keeps its login and sessions (`.kimi-code`). */
  home: string;
  /** Variables the worker adds, e.g. a provider of its own (`KIMI_MODEL_NAME`, `KIMI_MODEL_BASE_URL`…). */
  env?: Record<string, string>;
  /** The models it serves this way, the default first. Default: any, and the CLI's own default. */
  models?: string[];
}

/** Work ends with the turn: nothing scheduled or left in the background holds the job open. */
const UNATTENDED = {
  KIMI_CODE_BACKGROUND_PRINT_BACKGROUND_MODE: 'exit',
  KIMI_DISABLE_CRON: '1',
  KIMI_CODE_NO_AUTO_UPDATE: '1',
  KIMI_CODE_BUILTIN_PRODUCT_SKILLS: '0',
};

/** Settings that say nothing secret. */
const PASSES = /^KIMI_MODEL_(?!API_KEY$|BASE_URL$)[A-Z_]+$/;

/** Given a skills folder, the CLI looks for skills nowhere else; one that is not there has none. */
const NO_SKILLS = '/nonexistent/nectary-no-skills';

export class KimiAdapter implements AgentAdapter {
  readonly name = 'kimi';
  readonly models?: readonly string[];
  private readonly bin: string;
  private readonly home: string;
  private readonly extraEnv: Record<string, string>;

  constructor(options: KimiAdapterOptions) {
    this.bin = options.bin ?? 'kimi';
    this.home = options.home;
    if (options.models !== undefined) this.models = options.models;
    this.extraEnv = { ...options.env };
  }

  /**
   * 2.8.1 takes the prompt only as an argument. As `--prompt=<text>` it is one word whatever it
   * holds, so it cannot become a flag; other users of the machine can read it while it runs.
   */
  command(turn: AgentTurn): string[] {
    mustAllowAnyCommand('kimi', turn.tools);
    const argv = [this.bin, `--prompt=${withNote(turn)}`, '--output-format', 'stream-json', '--skills-dir', NO_SKILLS];
    // The one its variables name is a provider of its own to the CLI, with no alias to ask for it by.
    if (turn.model !== undefined && turn.model !== this.extraEnv.KIMI_MODEL_NAME) argv.push(`--model=${turn.model}`);
    if (turn.session !== null) argv.push(`--session=${turn.session}`);
    return argv;
  }

  stdin(): string {
    return '';
  }

  env(): Record<string, string> {
    return { ...UNATTENDED, ...this.extraEnv, HOME: this.home };
  }

  contained(): Contained | string {
    const { KIMI_MODEL_API_KEY: credential, KIMI_MODEL_BASE_URL: provider, KIMI_MODEL_NAME: model } = this.extraEnv;
    if (!credential || !provider || !model) {
      return 'kimi uses a login of its own, which stays on this machine: give it KIMI_MODEL_NAME, KIMI_MODEL_API_KEY and KIMI_MODEL_BASE_URL in --kimi-env';
    }
    const { env, left } = splitEnv(this.extraEnv, PASSES, ['KIMI_MODEL_API_KEY', 'KIMI_MODEL_BASE_URL']);
    return {
      provider,
      credential,
      left,
      inside: ({ home, address, token }) => new KimiAdapter({ home, env: { ...env, KIMI_MODEL_API_KEY: token, KIMI_MODEL_BASE_URL: address } }),
    };
  }

  reader(): KimiReader {
    return new KimiReader();
  }

  /** Sessions are `~/.kimi-code/sessions/<folder of the cwd>/<session>/`; its index mends itself. */
  forget(session: string): void {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) return;
    const root = join(this.home, '.kimi-code', 'sessions');
    let folders: string[];
    try {
      folders = readdirSync(root);
    } catch {
      return;
    }
    for (const folder of folders) if (folder.startsWith('wd_')) rmSync(join(root, folder, session), { recursive: true, force: true });
  }
}

interface KimiEvent {
  role?: string;
  type?: string;
  version?: string;
  session_id?: string;
  content?: unknown;
  tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
  status_code?: number;
  error_message?: string;
  message?: string;
}

const WORDS: FailureWords = {
  notLoggedIn: /no model configured|auth\.(login_required|token_missing)|provider\.auth_error|requires login|no credential configured|run \/login/i,
  rateLimited: /provider\.(rate_limit|overloaded)|rate[ _-]?limit|too many requests|quota|insufficient balance|concurrent request limit/i,
};

export class KimiReader extends JsonLinesReader<KimiEvent> {
  private version: string | undefined;
  private lastText = '';
  private completed = false;
  private limited = false;

  protected event(event: KimiEvent): string {
    if (event.role === 'assistant') {
      // The model answered: a limit met before this was got over.
      this.limited = false;
      const said = typeof event.content === 'string' ? event.content.trim() : '';
      if (said !== '') this.lastText = said;
      const calls = (event.tool_calls ?? []).map((call) => `> ${call.function?.name ?? 'tool'}${argumentHint(call.function?.arguments)}\n`);
      return (said === '' ? '' : `${said}\n`) + calls.join('');
    }
    switch (event.type) {
      case 'system.version':
        this.version = event.version;
        return `kimi ${event.version ?? ''} started\n`;
      case 'session.resume_hint':
        // Printed only when the turn completed.
        this.session = event.session_id ?? null;
        this.completed = true;
        return '';
      case 'turn.step.retrying':
        this.limited = event.status_code === 429 || event.status_code === 529;
        return `kimi: trying again: ${event.error_message ?? `status ${event.status_code ?? 'unknown'}`}\n`;
      case 'error':
        this.said(`${event.message ?? 'error'}\n`);
        return `kimi: ${event.message ?? 'error'}\n`;
      default:
        return '';
    }
  }

  end(code: number): RunOutcome {
    this.flush();
    // It prints neither the model nor the usage.
    const claimed: Claimed = { adapter: 'kimi', ...(this.version === undefined ? {} : { cli_version: this.version.slice(0, 64) }) };
    if (code === 0 && this.completed) return { kind: 'exited', code, message: text(this.lastText), claimed };
    const error = this.errors.trim() === '' ? `kimi ended with code ${code} and no finished turn` : this.errors.trim();
    const reason = failureReason(error, WORDS);
    return { kind: 'crashed', error: text(error), reason: reason === 'agent_crashed' && this.limited ? 'provider_rate_limited' : reason, claimed };
  }
}

function argumentHint(raw: string | undefined): string {
  if (raw === undefined) return '';
  try {
    const args = JSON.parse(raw) as Record<string, unknown>;
    for (const key of ['command', 'path', 'file_path', 'pattern', 'url']) {
      const value = args[key];
      if (typeof value === 'string' && value !== '') return ` ${hint(value)}`;
    }
  } catch {
    // Cut or odd arguments: the tool's name is enough.
  }
  return '';
}
