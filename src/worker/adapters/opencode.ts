// OpenCode as the agent of a job: `opencode run --format=json` in the job's folder, instructions on stdin, one
// JSON event per line, follow-ups through `--session` on the session the first turn reported.
// Checked against opencode-ai 1.19.6: "source" below is github.com/anomalyco/opencode at v1.19.6.
//
// It runs any command. Its config has permission rules by command, but no flag takes them, and its
// SECURITY.md says they are no isolation: only for queens whose policy allows any command.
//
// The worker's ~/.config/opencode stays out: config, agents, commands, plugins, skills, MCP servers and
// AGENTS.md. So do CLAUDE.md and the skills of ~/.claude and ~/.agents, and a config or an AGENTS.md at
// the top of the job's inputs. What stays in: ~/.opencode, which no variable moves (its plugins aside);
// what an administrator set for the machine; the model last used, as the default; and an AGENTS.md in
// a folder below the job's own, when the agent reads a file there.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Claimed, RunOutcome } from '../runner.ts';
import { splitEnv, type AgentAdapter, type AgentTurn, type Contained } from './adapter.ts';
import { failureReason, hint, JsonLinesReader, mustAllowAnyCommand, text, withNote, type FailureWords } from './json-lines.ts';

export interface OpencodeAdapterOptions {
  /** The CLI to run. Default `opencode`, found on PATH. */
  bin?: string;
  /** The worker's HOME, where the CLI keeps its login and sessions (`.local/share/opencode`). */
  home: string;
  /**
   * Variables the worker adds: a provider's key by the name the CLI knows it by (`ANTHROPIC_API_KEY`…), a
   * provider of its own in `OPENCODE_CONFIG_CONTENT`, or `OPENCODE_CONFIG`, a config file to take after all.
   */
  env?: Record<string, string>;
  /** The models it serves this way, as `provider/model`, the default first. Default: any, and the CLI's own default. */
  models?: string[];
}

/**
 * Nothing of the worker's or the inputs' setup comes in, and nothing is updated or fetched in the middle of
 * a job. The CLI's docs (cli.mdx) list them all but OPENCODE_PURE, OPENCODE_DISABLE_PROJECT_CONFIG and
 * OPENCODE_DISABLE_EXTERNAL_SKILLS, which are in its source (flag.ts, runtime-flags.ts).
 */
const UNATTENDED = {
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  OPENCODE_DISABLE_CLAUDE_CODE: '1',
  OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
  OPENCODE_PURE: '1',
};

/** Snapshots would copy the job's files into the worker's HOME; sharing would put the session on the web. */
const SETTINGS = { snapshot: false, share: 'disabled', autoupdate: false };

const CONFIG = 'OPENCODE_CONFIG_CONTENT';
/** The provider of the CLI's own maker. */
const ZEN = 'opencode';

/** Settings that say nothing secret. */
const PASSES = /^OPENCODE_(DISABLE_[A-Z_]+|EXPERIMENTAL_(OUTPUT_TOKEN_MAX|BASH_DEFAULT_TIMEOUT_MS))$/;
/** The same, of a provider and of a model in the config (source: v1/config/provider.ts). The rest may hold a header with a key. */
const PROVIDER_PASSES = ['npm', 'name', 'whitelist', 'blacklist'];
const MODEL_PASSES = ['id', 'name', 'attachment', 'reasoning', 'temperature', 'tool_call', 'interleaved', 'cost', 'limit', 'modalities'];

type Fields = Record<string, unknown>;

export class OpencodeAdapter implements AgentAdapter {
  readonly name = 'opencode';
  readonly models?: readonly string[];
  private readonly bin: string;
  private readonly home: string;
  private readonly extraEnv: Record<string, string>;
  private readonly config: Fields;

  constructor(options: OpencodeAdapterOptions) {
    this.bin = options.bin ?? 'opencode';
    this.home = options.home;
    if (options.models !== undefined) this.models = options.models;
    this.extraEnv = { ...options.env };
    this.config = parseConfig(this.extraEnv[CONFIG]);
  }

  /**
   * `--auto`: what its rules would ask a person (a path outside the folder, a `.env`) goes ahead; without
   * it `run` refuses, and the refusal ends the turn. Questions to a person are off in `run` as it is.
   * `--title`: without one it asks a model for a title, at the worker's cost. The log at ERROR, on stderr:
   * only there does it say that it is trying again, or why a turn could not start.
   */
  command(turn: AgentTurn): string[] {
    mustAllowAnyCommand('opencode', turn.tools);
    const argv = [this.bin, 'run', '--format=json', '--auto', '--title=nectary', '--print-logs', '--log-level=ERROR'];
    if (turn.model !== undefined) argv.push(`--model=${turn.model}`);
    if (turn.session !== null) argv.push(`--session=${turn.session}`);
    return argv;
  }

  /** With no message among its arguments it takes stdin as the message, whole and as text. */
  stdin(turn: AgentTurn): string {
    return withNote(turn);
  }

  /**
   * Its config folder is another, empty one, which it wants to write to; its login is not there but in
   * `.local/share/opencode`. The commands of the job see XDG_CONFIG_HOME too. A worker that wants its own
   * setup in can give XDG_CONFIG_HOME, or OPENCODE_CONFIG for the config file alone.
   */
  env(): Record<string, string> {
    const config: Fields = { ...this.config, ...SETTINGS };
    if (!this.hasZenKey()) config.disabled_providers = [...new Set([...listOf(this.config.disabled_providers), ZEN])];
    return {
      ...UNATTENDED,
      XDG_CONFIG_HOME: join(this.home, '.cache', 'nectary', 'opencode-config'),
      ...this.extraEnv,
      [CONFIG]: JSON.stringify(config),
      HOME: this.home,
    };
  }

  /**
   * With no login at all the CLI does not stop: it sends the work to its maker's free models, some of which
   * learn from it. A worker lends what it has a login for, so that provider is off unless there is a key for it.
   */
  private hasZenKey(): boolean {
    if (this.extraEnv.OPENCODE_API_KEY) return true;
    if (fieldsOf(fieldsOf(fieldsOf(this.config.provider)[ZEN]).options).apiKey) return true;
    try {
      // As the CLI does (source: auth/index.ts): the variable, else the file. Only whether there is one.
      const logins = this.extraEnv.OPENCODE_AUTH_CONTENT || readFileSync(join(this.extraEnv.XDG_DATA_HOME ?? join(this.home, '.local', 'share'), 'opencode', 'auth.json'), 'utf8');
      return Object.hasOwn(fieldsOf(JSON.parse(logins)), ZEN);
    } catch {
      return false;
    }
  }

  /**
   * Only with one provider in OPENCODE_CONFIG_CONTENT, with `options.baseURL` and `options.apiKey`: a key by
   * its variable alone does not say where it goes, and the CLI has no variable for a base URL.
   */
  contained(): Contained | string {
    const providers = Object.entries(fieldsOf(this.config.provider));
    const [id, given] = providers[0] ?? ['', {}];
    const { options, models, ...about } = fieldsOf(given);
    const { apiKey, baseURL, ...otherOptions } = fieldsOf(options);
    const used: string[] = [CONFIG];
    const credential = this.valueOf(apiKey, used);
    const provider = this.valueOf(baseURL, used);
    if (providers.length > 1) return `--opencode-env has several providers in ${CONFIG}: keep one`;
    if (!credential || !provider) {
      return `opencode uses a login of its own, which stays on this machine: give it a provider with options.apiKey and options.baseURL in ${CONFIG} in --opencode-env`;
    }
    if (!URL.canParse(provider)) return `--opencode-env has a baseURL in ${CONFIG} that is not a URL`;

    const { env, left } = splitEnv(this.extraEnv, PASSES, used);
    const at = `${CONFIG}: `;
    const pick = (fields: Fields, names: string[], where: string): Fields => {
      left.push(...Object.keys(fields).filter((name) => !names.includes(name)).map((name) => `${at}${where}${name}`));
      return Object.fromEntries(Object.entries(fields).filter(([name]) => names.includes(name)));
    };
    const { provider: _provider, ...rest } = this.config;
    const config = pick(rest, ['$schema', 'model', 'small_model'], '');
    const known: Fields = pick(about, PROVIDER_PASSES, `${id}.`);
    pick(otherOptions, [], `${id}.options.`);
    if (models !== undefined) {
      known.models = Object.fromEntries(Object.entries(fieldsOf(models)).map(([model, fields]) => [model, pick(fieldsOf(fields), MODEL_PASSES, `${id}.${model}.`)]));
    }
    return {
      provider,
      credential,
      left,
      inside: ({ home, address, token }) =>
        new OpencodeAdapter({
          home,
          env: {
            ...env,
            // Its list of models comes with it, and a newer one cannot be reached from in there.
            OPENCODE_DISABLE_MODELS_FETCH: '1',
            [CONFIG]: JSON.stringify({ ...config, enabled_providers: [id], provider: { [id]: { ...known, options: { baseURL: address, apiKey: token } } } }),
          },
        }),
    };
  }

  /** A setting as the CLI reads it: `{env:NAME}` is that variable. What it would read from a file is not looked for. */
  private valueOf(value: unknown, used: string[]): string {
    if (typeof value !== 'string' || value.includes('{file:')) return '';
    return value.replace(/\{env:([^}]+)\}/g, (_, name: string) => {
      used.push(name);
      return this.extraEnv[name] ?? '';
    });
  }

  reader(): OpencodeReader {
    return new OpencodeReader();
  }

  /**
   * Sessions are rows of `~/.local/share/opencode/opencode.db`, those of subagents too: the CLI's own command
   * deletes them all, whatever its tables are by then. What stays: long tool outputs, in `tool-output/`,
   * which name no session and which the CLI drops after a week.
   */
  forget(session: string, cwd: string): void {
    if (!/^ses_[A-Za-z0-9]{1,64}$/.test(session)) return;
    // It waits: the job's folder goes next. A CLI that is gone or hangs is not the job's failure.
    spawnSync(this.bin, ['session', 'delete', session], {
      cwd: existsSync(cwd) ? cwd : this.home,
      env: { PATH: process.env.PATH, ...this.env() },
      stdio: 'ignore',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    });
  }
}

/** The worker's own config, to add to. Its content may hold a key: an error does not repeat it. */
function parseConfig(content: string | undefined): Fields {
  if (content === undefined || content.trim() === '') return {};
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(content);
  } catch {
    // Said below.
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${CONFIG} is not a JSON object on one line`);
  return parsed as Fields;
}

function fieldsOf(value: unknown): Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * What `run` prints with `--format=json` (source: cli/cmd/run.ts): `type`, `sessionID` and either `part`, as in
 * schema/src/v1/session.ts, or `error`, as in session/message-v2.ts. All five types were seen in real output.
 */
interface OpencodeEvent {
  type?: string;
  sessionID?: string;
  part?: {
    text?: string;
    tool?: string;
    state?: { status?: string; input?: Fields; error?: string };
    reason?: string;
    cost?: number;
    tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
  };
  error?: { name?: string; data?: { message?: string; statusCode?: number } };
}

const WORDS: FailureWords = {
  // The first is what 1.19.6 says with no login; ProviderAuthError and the hint to log in are from its source.
  notLoggedIn: /ProviderNoProvidersError|ProviderAuthError|\(status 401\)|unauthorized|(invalid|incorrect) api key|opencode auth login/i,
  rateLimited: /\(status (429|529)\)|rate[ _-]?limit|usage limit|too many requests|quota|overloaded|insufficient balance/i,
};

/** One line of its log, as `--print-logs` prints it. */
const LOG_LINE = /^timestamp=\S+ level=[A-Z]+ /;
const COLOURS = /\x1b\[[0-9;]*m/g;

export class OpencodeReader extends JsonLinesReader<OpencodeEvent> {
  private started = false;
  private completed = false;
  private lastText = '';
  private log = '';
  private readonly usage: Record<string, number> = {};

  protected event(event: OpencodeEvent): string {
    if (typeof event.sessionID === 'string' && event.sessionID !== '') this.session = event.sessionID;
    const part = event.part ?? {};
    switch (event.type) {
      case 'step_start': {
        // The model answers: what went wrong before this was got over.
        this.errors = '';
        this.completed = false;
        const first = !this.started;
        this.started = true;
        return first ? 'opencode started\n' : '';
      }
      case 'text': {
        const said = typeof part.text === 'string' ? part.text.trim() : '';
        if (said === '') return '';
        this.lastText = said;
        return `${said}\n`;
      }
      case 'tool_use': {
        // Printed once the tool has ended, well or not: while it runs, the CLI says nothing.
        const failed = part.state?.status === 'error' ? ` (failed: ${hint(part.state.error ?? 'error')})` : '';
        return `> ${part.tool ?? 'tool'}${inputHint(part.state?.input)}${failed}\n`;
      }
      case 'step_finish':
        // After these two it goes on with another step (source: session/prompt.ts).
        this.completed = part.reason !== 'tool-calls' && part.reason !== 'unknown';
        this.count(part);
        return '';
      case 'error': {
        const { name, data } = event.error ?? {};
        const kind = name === undefined || name === 'APIError' || name === 'UnknownError' ? '' : `${name}: `;
        const status = data?.statusCode === undefined ? '' : ` (status ${data.statusCode})`;
        const message = `${kind}${data?.message ?? 'error'}${status}`;
        this.completed = false;
        this.said(`${message}\n`);
        return `opencode: ${message}\n`;
      }
      default:
        return '';
    }
  }

  override stderr(piece: string): string {
    this.log += piece;
    const lines = this.log.split('\n');
    this.log = lines.pop()!;
    return lines.map((line) => this.logLine(line)).join('');
  }

  /** A line of its log holds a stack, on one line: only what went wrong is shown. */
  private logLine(raw: string): string {
    const line = raw.replace(COLOURS, '').trimEnd();
    if (line === '') return '';
    const wrong = LOG_LINE.test(line) ? (logged(line, 'error.error') ?? logged(line, 'error') ?? logged(line, 'cause')) : undefined;
    const said = wrong === undefined ? line : `${logged(line, 'message') ?? 'error'}: ${wrong.split('\n')[0]}`;
    // It says the same each time it tries again: kept once, shown each time.
    if (!this.errors.includes(`${said}\n`)) this.said(`${said}\n`);
    return wrong === undefined ? `${said}\n` : `opencode: ${said}\n`;
  }

  /** The usage is of each step: summed. Its cost is 0 for a model it has no price of, which says nothing. */
  private count({ tokens, cost }: NonNullable<OpencodeEvent['part']>): void {
    const step = { input: tokens?.input, output: tokens?.output, reasoning: tokens?.reasoning, cache_read: tokens?.cache?.read, cache_write: tokens?.cache?.write, cost_usd: cost === 0 ? undefined : cost };
    for (const [name, value] of Object.entries(step)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) this.usage[name] = (this.usage[name] ?? 0) + value;
    }
  }

  end(code: number): RunOutcome {
    this.flush();
    this.logLine(this.log);
    this.log = '';
    // The stream names neither the model nor the version, and leaves out what subagents used.
    const claimed: Claimed = { adapter: 'opencode', ...(Object.keys(this.usage).length === 0 ? {} : { usage: this.usage }) };
    if (code === 0 && this.completed) return { kind: 'exited', code, message: text(this.lastText), claimed };
    const error = this.errors.trim() === '' ? `opencode ended with code ${code} and no finished turn` : this.errors.trim();
    return { kind: 'crashed', error: text(error), reason: failureReason(error, WORDS), claimed };
  }
}

/** The value of `name=` in a line of the log: a bare word, or a JSON string. */
function logged(line: string, name: string): string | undefined {
  const value = new RegExp(` ${name.replace('.', '\\.')}=("(?:[^"\\\\]|\\\\.)*"|\\S+)`).exec(line)?.[1];
  if (value === undefined || !value.startsWith('"')) return value;
  try {
    return JSON.parse(value) as string;
  } catch {
    return value;
  }
}

/** The names its tools give what they work on (source: tool/*.ts). */
function inputHint(input: Fields | undefined): string {
  for (const key of ['command', 'filePath', 'pattern', 'url', 'query', 'description', 'name']) {
    const value = input?.[key];
    if (typeof value === 'string' && value !== '') return ` ${hint(value)}`;
  }
  return '';
}
