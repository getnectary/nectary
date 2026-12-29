// `node scripts/local.ts [--home ~/.nectary] [--port 7070]`: sets up this machine to use Nectary
// from this repo, with one worker of its own. Makes what is missing and never overwrites:
//
//   <repo>/.nectary/queen.key        the queen's key (the bridge's default place, git-ignored)
//   <repo>/.mcp.json                 the bridge as an MCP server for the queen (Claude Code here)
//   <home>/worker/worker.key         the worker's key
//   <home>/worker/policy.json         works for this queen only, on this machine (host), claude
//   <home>/worker/claude.env         variables for the worker's claude CLI (another provider), 0600
//
// Node and worker live outside the repo on purpose: the worker's folders must not sit inside the
// project. Prints the two commands to start, each in its own terminal; the queen starts the bridge.

import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadKey } from '../src/cli/common.ts';
import { takeUpHome, takeUpQueen } from '../src/cli/old-names.ts';
import { systemRandom } from '../src/runtime/index.ts';

const REPO = resolve(import.meta.dirname, '..');

const { values } = parseArgs({
  options: { home: { type: 'string', default: join(homedir(), '.nectary') }, port: { type: 'string', default: '7070' } },
});
const home = resolve(values.home);
const url = `http://127.0.0.1:${values.port}`;

function writeOnce(path: string, text: string, mode = 0o644): boolean {
  if (existsSync(path)) return false;
  writeFileSync(path, text, { mode, flag: 'wx' });
  return true;
}

// Queen side, in the repo: what the bridge would make on its first start.
const queenDir = join(REPO, '.nectary');
mkdirSync(queenDir, { recursive: true, mode: 0o700 });
writeOnce(join(queenDir, '.gitignore'), '*\n');
takeUpQueen(queenDir);
const queen = loadKey(join(queenDir, 'queen.key'), systemRandom);

// Worker and node side, outside the repo.
await takeUpHome(home);
const workerDir = join(home, 'worker');
mkdirSync(workerDir, { recursive: true, mode: 0o700 });
mkdirSync(join(home, 'node'), { recursive: true, mode: 0o700 });
const worker = loadKey(join(workerDir, 'worker.key'), systemRandom);

const policy = {
  queens: { [queen.id]: { kinds: ['agent', 'command'], sandboxes: ['host'], agent_tools: [] } },
  adapters: ['claude'],
  resources: { cpu: 4, memory_mb: 8192 },
  egress: [],
  max_wall_s: 3600,
  max_out_bytes: 100 * 1024 * 1024,
  slots: 1,
  keep_idle_ms: 30 * 60 * 1000,
};
const policyPath = join(workerDir, 'policy.json');
if (!writeOnce(policyPath, JSON.stringify(policy, null, 2) + '\n')) {
  process.stderr.write(`kept ${policyPath}: check it still names queen ${queen.id}\n`);
}

const envPath = join(workerDir, 'claude.env');
writeOnce(
  envPath,
  [
    '# Variables for the worker\'s claude CLI. Empty: claude uses its own login.',
    '# DeepSeek through its Anthropic-compatible API (check names and models against its docs):',
    '# ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic',
    '# ANTHROPIC_AUTH_TOKEN=sk-...',
    '# ANTHROPIC_MODEL=deepseek-chat',
    '# ANTHROPIC_SMALL_FAST_MODEL=deepseek-chat',
    '# API_TIMEOUT_MS=600000',
    '# CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
    '',
  ].join('\n'),
  0o600,
);
chmodSync(envPath, 0o600);

const mcp = {
  mcpServers: {
    nectary: { command: 'node', args: [join(REPO, 'src/cli/bridge.ts'), '--node', url, '--worker', worker.id] },
  },
};
const mcpPath = join(REPO, '.mcp.json');
if (!writeOnce(mcpPath, JSON.stringify(mcp, null, 2) + '\n')) {
  process.stderr.write(`kept ${mcpPath}: its nectary server must say --node ${url} --worker ${worker.id}\n`);
}

process.stdout.write(
  [
    `queen  ${queen.id}`,
    `worker ${worker.id}`,
    '',
    'Terminal 1, the node:',
    `  node ${join(REPO, 'src/cli/node.ts')} --listen 127.0.0.1:${values.port} --queen ${queen.id} --worker ${worker.id} --store ${join(home, 'node', 'node.db')}`,
    'Terminal 2, the worker (fill claude.env first to use another provider):',
    `  node ${join(REPO, 'src/cli/worker.ts')} --node ${url} --key ${join(workerDir, 'worker.key')} --policy ${policyPath} --work ${join(home, 'worker', 'work')} --claude-env ${envPath}`,
    'Then restart Claude Code in this repo and approve the nectary MCP server.',
    `The same jobs from a shell, once it has started: node ${join(REPO, 'src/cli/jobs.ts')} --help`,
    '',
  ].join('\n'),
);
