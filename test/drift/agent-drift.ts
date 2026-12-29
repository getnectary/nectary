// `node test/drift/agent-drift.ts <kimi|codex> [--bin <path>] [--env <file>] [--home <dir>] [--record <dir>]`:
// runs the real CLI on a tiny job, a follow-up and the clean-up, and checks that its output still
// reads as the adapter expects. Outside `pnpm check`: it needs the CLI installed and logged in (or
// a provider in --env), spends a little of the account's usage, and is not deterministic. Exits 1
// saying what changed. `test/drift/claude-drift.ts` does the same, and more, for Claude Code.
//
// --home: another HOME for the CLI, where its login and sessions are. --record: writes what the
// CLI printed there; review it before committing.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ANY_COMMAND, CodexAdapter, codexVersionProblem, KimiAdapter, parseClaudeEnv, type AgentAdapter, type RunOutcome } from '../../src/worker/index.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { bin: { type: 'string' }, env: { type: 'string' }, home: { type: 'string' }, record: { type: 'string' } },
});
const name = positionals[0];
if (name !== 'kimi' && name !== 'codex') throw new Error('which CLI: kimi or codex');
const home = resolve(values.home ?? homedir());
const env = values.env === undefined ? {} : parseClaudeEnv(readFileSync(values.env, 'utf8'));
const options = { home, env, ...(values.bin === undefined ? {} : { bin: values.bin }) };
const adapter: AgentAdapter = name === 'kimi' ? new KimiAdapter(options) : new CodexAdapter(options);
const sessions = join(home, name === 'kimi' ? '.kimi-code' : '.codex', 'sessions');

const problems: string[] = [];
const check = (ok: boolean, what: string): void => {
  if (!ok) problems.push(what);
};
const root = mkdtempSync(join(tmpdir(), `nectary-${name}-drift-`));
const work = join(root, 'work');
mkdirSync(join(work, 'out'), { recursive: true });
writeFileSync(join(work, 'notes.md'), 'The office build takes 40 minutes on a laptop and 6 on the big machine.\n');
const summary = (): string => (existsSync(join(work, 'out', 'summary.md')) ? readFileSync(join(work, 'out', 'summary.md'), 'utf8') : '');

function turn(label: string, instructions: string, session: string | null): { outcome: RunOutcome; session: string | null } {
  const spec = { instructions, session, tools: [ANY_COMMAND] };
  const [bin, ...args] = adapter.command(spec);
  // The environment a worker gives it, and nothing else.
  const ran = spawnSync(bin!, args, {
    cwd: work,
    input: adapter.stdin?.(spec) ?? instructions,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, TMPDIR: root, ...adapter.env() },
    timeout: 300_000,
  });
  const reader = adapter.reader();
  const shown = reader.stdout(ran.stdout ?? '') + reader.stderr(ran.stderr ?? '');
  const outcome = reader.end(ran.status ?? 1);
  process.stdout.write(`--- ${label}, exit ${ran.status}\n${shown.slice(-3_000)}\n=> ${JSON.stringify(outcome).slice(0, 600)}\n`);
  if (values.record !== undefined) {
    mkdirSync(values.record, { recursive: true });
    writeFileSync(join(values.record, `${label}.jsonl`), ran.stdout ?? '');
    writeFileSync(join(values.record, `${label}.stderr.txt`), ran.stderr ?? '');
  }
  return { outcome, session: reader.session };
}

const kept = (session: string): boolean =>
  existsSync(sessions) && readdirSync(sessions, { recursive: true, encoding: 'utf8' }).some((path) => path.includes(session) && !path.startsWith('.'));

try {
  if (name === 'codex') {
    const problem = codexVersionProblem(spawnSync(values.bin ?? 'codex', ['--version'], { encoding: 'utf8' }).stdout ?? '');
    if (problem !== null) throw new Error(problem);
  }
  const first = turn('done', 'Read notes.md and write a one-line summary of it to out/summary.md. Then say "done".', null);
  check(first.outcome.kind === 'exited' && first.outcome.code === 0, `the turn did not end done: ${JSON.stringify(first.outcome)}`);
  check(first.outcome.kind === 'exited' && first.outcome.message !== '', 'the final message no longer reads');
  check(summary() !== '', 'the agent did not write out/summary.md');
  check(first.session !== null, 'the stream no longer names its session');
  if (first.session !== null) {
    const second = turn('followup', 'Add a first line "# Build times" to out/summary.md.', first.session);
    check(second.outcome.kind === 'exited' && second.outcome.code === 0, `the follow-up did not end done: ${JSON.stringify(second.outcome)}`);
    check(second.session === first.session, `the follow-up is another session (${first.session} then ${second.session})`);
    check(summary().startsWith('# Build times'), 'the follow-up did not change out/summary.md');
    check(kept(first.session), `the session is not kept under ${sessions}`);
    adapter.forget?.(first.session, work);
    check(!kept(first.session), 'forget left the session in place');
  }
} catch (thrown) {
  problems.push(`the script itself failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (problems.length > 0) {
  process.stderr.write(`${name} drifted from what the adapter reads:\n- ${problems.join('\n- ')}\n`);
  process.exit(1);
}
process.stdout.write(`${name} output still reads as the adapter expects\n`);
