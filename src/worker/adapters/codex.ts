// OpenAI's Codex CLI as the agent of a job: `codex exec --json` in the job's folder, instructions on stdin,
// one JSON event per line, follow-ups through `resume` on the thread the first turn reported.
// Checked against codex-cli 0.179.0.
//
// It runs any command without asking, inside its own sandbox: writes only in the job's folder and
// the temporary folders, no network. Reads are not confined, and it cannot be limited to some
// commands: only for queens whose policy allows any command.
//
// The worker's config.toml, rules, hooks and MCP servers stay out, and so does an AGENTS.md among
// the inputs. The worker's own ~/.codex/AGENTS.md stays in: it lives where the login does and no
// flag leaves it out.
//
// In a container it goes with a key that stays outside, or with the login of a ChatGPT plan, which goes in: a file that
// the CLI renews, made for this worker alone in the folder that CODEX_HOME of its env file names.

import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Claimed, RunOutcome } from '../runner.ts';
import { splitEnv, type AgentAdapter, type AgentTurn, type Contained, type ContainedLogin, type InsideContainer } from './adapter.ts';
import { failureReason, hint, JsonLinesReader, mustAllowAnyCommand, text, withNote, type FailureWords } from './json-lines.ts';

export interface CodexAdapterOptions {
  /** The CLI to run. Default `codex`, found on PATH. */
  bin?: string;
  /** The worker's HOME, where the CLI keeps its login and sessions (`.codex`). */
  home: string;
  /** Variables the worker adds, e.g. `CODEX_API_KEY`. */
  env?: Record<string, string>;
  /** Set where a container holds the CLI: its own sandbox does not start in one. */
  contained?: boolean;
  /** The provider's base URL, where it is not the CLI's own. */
  containedAt?: string;
  /** The models it serves this way, the default first. Default: any, and the CLI's own default. */
  models?: string[];
}

const PROVIDER = 'https://api.openai.com/v1';
/** Where a ChatGPT login works, and where it is renewed. */
const LOGIN_HOSTS = ['chatgpt.com', 'auth.openai.com'];

const FLAGS = [
  '--json',
  '--skip-git-repo-check',
  '--ignore-user-config',
  '--ignore-rules',
  '-c', 'approval_policy="never"',
  '-c', 'features.hooks=false',
  '-c', 'project_doc_max_bytes=0',
  '-c', 'skills.include_instructions=false',
] as const;

/**
 * Why the CLI that printed `version` cannot be driven, or null. The 2025 JavaScript CLI of the
 * same name has no `exec`: it would take the word as its prompt.
 */
export function codexVersionProblem(version: string): string | null {
  if (/^codex-cli \d/.test(version.trim())) return null;
  return `codex says it is version "${hint(version)}", which has no "codex exec --json": update it`;
}

export class CodexAdapter implements AgentAdapter {
  readonly name = 'codex';
  readonly models?: readonly string[];
  private readonly bin: string;
  private readonly home: string;
  private readonly extraEnv: Record<string, string>;
  private readonly isContained: boolean;
  private readonly containedAt: string | null;

  constructor(options: CodexAdapterOptions) {
    this.bin = options.bin ?? 'codex';
    this.home = options.home;
    if (options.models !== undefined) this.models = options.models;
    this.extraEnv = { ...options.env };
    this.isContained = options.contained === true;
    this.containedAt = options.containedAt ?? null;
  }

  command(turn: AgentTurn): string[] {
    mustAllowAnyCommand('codex', turn.tools);
    // `resume` takes no --sandbox: every flag goes before it.
    const argv = [this.bin, 'exec', ...FLAGS, '--sandbox', this.isContained ? 'danger-full-access' : 'workspace-write'];
    if (this.containedAt !== null) argv.push('-c', `openai_base_url=${JSON.stringify(this.containedAt)}`);
    if (turn.model !== undefined) argv.push(`--model=${turn.model}`);
    if (turn.session !== null) argv.push('resume', turn.session);
    return [...argv, '-'];
  }

  stdin(turn: AgentTurn): string {
    return withNote(turn);
  }

  env(): Record<string, string> {
    return { ...this.extraEnv, HOME: this.home };
  }

  contained(): Contained | ContainedLogin | string {
    const { CODEX_API_KEY: credential, CODEX_HOME: folder } = this.extraEnv;
    if (credential && folder) return '--codex-env has CODEX_API_KEY and CODEX_HOME both: keep one';
    if (folder) {
      const path = join(folder, 'auth.json');
      if (tokensOf(readIf(path)) === null) return `no ChatGPT login in ${folder}, the CODEX_HOME of --codex-env: make one there with "codex login --device-auth"`;
      return {
        secrets: {},
        file: { path, variable: 'CODEX_HOME', secrets: loginSecrets, renews },
        hosts: LOGIN_HOSTS,
        left: splitEnv(this.extraEnv, /^$/, ['CODEX_HOME']).left,
        inside: ({ home }: Pick<InsideContainer, 'home'>) => new CodexAdapter({ home, contained: true }),
      };
    }
    if (!credential) return 'codex uses a login of its own, which stays on this machine: give it CODEX_API_KEY in --codex-env, or CODEX_HOME, a folder with a login made for this worker';
    return {
      provider: PROVIDER,
      credential,
      left: splitEnv(this.extraEnv, /^$/, ['CODEX_API_KEY']).left,
      inside: ({ home, address, token }: InsideContainer) => new CodexAdapter({ home, env: { CODEX_API_KEY: token }, contained: true, containedAt: address }),
    };
  }

  reader(): CodexReader {
    return new CodexReader();
  }

  /** Threads are, in its folder, `sessions/<year>/<month>/<day>/rollout-<time>-<thread>.jsonl`. */
  forget(session: string): void {
    if (!/^[0-9a-f-]{36}$/.test(session)) return;
    const root = join(this.extraEnv.CODEX_HOME || join(this.home, '.codex'), 'sessions');
    let names: string[];
    try {
      names = readdirSync(root, { recursive: true, encoding: 'utf8' });
    } catch {
      return;
    }
    for (const name of names) if (name.endsWith(`-${session}.jsonl`)) rmSync(join(root, name), { force: true });
  }
}

interface Tokens {
  id_token: string;
  access_token: string;
  refresh_token: string;
  account_id: string | null;
}

/** The tokens of a ChatGPT login, whole, as `auth.json` has them; null when there is none in `text`. */
function tokensOf(text: string): Tokens | null {
  let tokens: Partial<Record<keyof Tokens, unknown>> | null | undefined;
  try {
    tokens = (JSON.parse(text) as { tokens?: typeof tokens } | null)?.tokens;
  } catch {
    return null;
  }
  const { id_token, access_token, refresh_token, account_id } = tokens ?? {};
  if (typeof id_token !== 'string' || typeof access_token !== 'string' || typeof refresh_token !== 'string') return null;
  if (id_token === '' || access_token === '' || refresh_token === '') return null;
  return { id_token, access_token, refresh_token, account_id: typeof account_id === 'string' ? account_id : null };
}

/** Of a signed token only the signature: without it the rest is worth nothing, and it begins as any other token of the same kind does. */
function loginSecrets(text: string): string[] {
  const tokens = tokensOf(text);
  if (tokens === null) return [];
  return [tokens.refresh_token, ...[tokens.access_token, tokens.id_token].map((token) => token.split('.')[2] || token)];
}

/** The same account: a job that put another there would have the next ones work, and be read, in it. */
function renews(before: string, after: string): boolean {
  const [was, is] = [tokensOf(before), tokensOf(after)];
  return was !== null && is !== null && was.account_id === is.account_id;
}

function readIf(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

interface CodexEvent {
  type?: string;
  thread_id?: string;
  message?: string;
  error?: { message?: string };
  usage?: Record<string, unknown>;
  item?: { type?: string; text?: string; command?: string; message?: string; changes?: Array<{ path?: string }> };
}

const WORDS: FailureWords = {
  notLoggedIn: /not logged in|401 unauthorized|run `codex login`|(log out and|please) sign in again/i,
  rateLimited: /usage limit|rate[ _-]?limit|too many requests|quota exceeded|out of credits|spend (cap|limit)|to use codex with your chatgpt plan/i,
};

export class CodexReader extends JsonLinesReader<CodexEvent> {
  private lastText = '';
  private completed = false;
  private usage: Record<string, number> = {};

  protected event(event: CodexEvent): string {
    const item = event.item ?? {};
    switch (event.type) {
      case 'thread.started':
        this.session = event.thread_id ?? null;
        return 'codex started\n';
      case 'item.started':
        return item.type === 'command_execution' ? `> ${hint(item.command ?? 'command')}\n` : '';
      case 'item.completed':
        if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim() !== '') {
          this.lastText = item.text.trim();
          return `${this.lastText}\n`;
        }
        if (item.type === 'file_change') return (item.changes ?? []).map((change) => `> edit ${change.path ?? 'a file'}\n`).join('');
        // A warning, as a rule: what ends the turn comes as an event of its own.
        return item.type === 'error' ? `codex: ${item.message ?? 'error'}\n` : '';
      case 'turn.completed':
        this.completed = true;
        for (const [name, value] of Object.entries(event.usage ?? {})) {
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) this.usage[name] = value;
        }
        return '';
      case 'error':
      case 'turn.failed': {
        const message = event.message ?? event.error?.message ?? 'error';
        // The same words come twice, as the error and as the end of the turn.
        if (this.errors.endsWith(`${message}\n`)) return '';
        this.said(`${message}\n`);
        return `codex: ${message}\n`;
      }
      default:
        return '';
    }
  }

  end(code: number): RunOutcome {
    this.flush();
    // The stream names neither the model nor the version; the usage is the whole thread's so far.
    const claimed: Claimed = { adapter: 'codex', ...(Object.keys(this.usage).length === 0 ? {} : { usage: this.usage }) };
    if (code === 0 && this.completed) return { kind: 'exited', code, message: text(this.lastText), claimed };
    const error = this.errors.trim() === '' ? `codex ended with code ${code} and no finished turn` : this.errors.trim();
    return { kind: 'crashed', error: text(error), reason: failureReason(error, WORDS), claimed };
  }
}
