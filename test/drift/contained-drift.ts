// `node test/drift/contained-drift.ts <claude|codex|kimi> --image <name@sha256:...>`: runs the real CLI
// that the image carries in a container, as a donor does, on a turn and a follow-up, and checks that it
// still works with its credential outside. The provider is a scripted one on 127.0.0.1: no account, no
// cost. Outside `pnpm check`: it needs Docker and the image. Exits 1 saying what changed.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ANY_COMMAND, ClaudeAdapter, CodexAdapter, DiskWorkspaces, DockerRunner, KimiAdapter, parsePolicy, type AgentAdapter, type DiskWorkspace } from '../../src/donor/index.ts';
import { JobSchema } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { image: { type: 'string' } } });
const name = positionals[0] ?? '';
if (!['claude', 'codex', 'kimi'].includes(name) || values.image === undefined) throw new Error('usage: contained-drift.ts <claude|codex|kimi> --image <name@sha256:...>');

const KEY = 'the-real-key';
const SAID = 'scripted answer';
const asked: Array<{ path: string; key: string }> = [];

function stream(res: ServerResponse, events: Array<[string | null, unknown]>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of events) res.write(`${event === null ? '' : `event: ${event}\n`}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  res.end();
}

const typed = (events: Array<{ type: string } & Record<string, unknown>>): Array<[string, unknown]> => events.map((event) => [event.type, event]);
const item = { type: 'message', role: 'assistant', id: 'i1', content: [{ type: 'output_text', text: SAID }] };
const chunk = (delta: unknown, finish_reason: string | null) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'scripted', choices: [{ index: 0, delta, finish_reason }] });
/** What each provider's API streams for one plain answer. */
const ANSWERS: Record<string, Array<[string | null, unknown]>> = {
  '/messages': typed([
    { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'scripted', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: SAID } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]),
  '/responses': typed([
    { type: 'response.created', response: { id: 'r1' } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r1', output: [item], usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
  ]),
  '/chat/completions': [[null, chunk({ role: 'assistant', content: SAID }, null)], [null, chunk({}, 'stop')], [null, '[DONE]']],
};

const server = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const path = (req.url ?? '').split('?')[0]!;
    asked.push({ path, key: String(req.headers['x-api-key'] ?? req.headers.authorization ?? '') });
    const answer = Object.entries(ANSWERS).find(([end]) => path.endsWith(end));
    if (answer === undefined) res.writeHead(404).end('{}');
    else stream(res, answer[1]);
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const provider = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

function adapter(): AgentAdapter {
  const home = '/nonexistent';
  if (name === 'claude') return new ClaudeAdapter({ home, env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: provider } });
  if (name === 'kimi') return new KimiAdapter({ home, env: { KIMI_MODEL_NAME: 'scripted', KIMI_MODEL_API_KEY: KEY, KIMI_MODEL_BASE_URL: `${provider}/v1` } });
  // Its provider is not the donor's to choose: only here is it another.
  const codex = new CodexAdapter({ home, env: { CODEX_API_KEY: KEY } });
  const contained = codex.contained();
  if (typeof contained === 'string') throw new Error(contained);
  return { name, command: (turn) => codex.command(turn), env: () => codex.env(), reader: () => codex.reader(), contained: () => ({ ...contained, provider: `${provider}/v1` }) };
}

const keys = new SeededRandom(59);
const project = newKeyPair(keys);
const policy = parsePolicy({
  projects: { [project.id]: { kinds: ['agent'], sandboxes: ['docker'], agent_tools: [ANY_COMMAND] } },
  adapters: [name],
  agent_images: { [name]: [values.image] },
  resources: { cpu: 2, memory_mb: 2048 },
  max_wall_s: 3600,
  max_out_bytes: 1_000_000,
  slots: 1,
  keep_idle_ms: 0,
});
const root = mkdtempSync(join(tmpdir(), `nectary-${name}-contained-`));
const problems: string[] = [];
try {
  const runner = new DockerRunner({ clock: systemClock, random: systemRandom, root, policy: () => policy, adapters: [adapter()] });
  const spaces = new DiskWorkspaces({ root, blobs: () => Promise.reject(new Error('no inputs here')), random: systemRandom });
  const job = JobSchema.parse(agentJob(project, keys, { run: { kind: 'agent', instructions: 'Answer.', adapters: [name] }, inputs: [] }));
  const space = spaces.create(job.job_id) as DiskWorkspace;
  for (const more of [undefined, 'Answer again.']) {
    const label = more === undefined ? 'turn' : 'follow-up';
    let output = '';
    const followup = more === undefined ? undefined : { job_id: job.job_id, project: project.id, seq: 1, prev_result: 'a'.repeat(64), instructions: more, expires_at_ms: job.expires_at_ms };
    const handle = runner.run(job, space, (text) => (output += text), followup);
    const late = systemClock.after(60_000, () => handle.stop());
    const outcome = await handle.outcome;
    late();
    process.stdout.write(`--- ${label}\n${output.slice(-2_000)}\n=> ${JSON.stringify(outcome).slice(0, 600)}\n`);
    if (outcome.kind !== 'exited' || outcome.code !== 0 || !outcome.message.includes(SAID)) problems.push(`the ${label} did not end done with the provider's answer`);
  }
  if (asked.length < 2) problems.push(`the provider was asked ${asked.length} times, not once per turn`);
  if (asked.some(({ key }) => !key.endsWith(KEY))) problems.push('a request reached the provider without the donor\'s key');
} catch (thrown) {
  problems.push(`the script itself failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
}

if (problems.length > 0) {
  process.stderr.write(`${name} no longer works in a container as the adapter expects:\n- ${problems.join('\n- ')}\n`);
  process.exit(1);
}
process.stdout.write(`${name} works in a container with its credential outside\n`);
