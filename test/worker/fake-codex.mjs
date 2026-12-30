// Stands in for the codex CLI in a container, with a ChatGPT login: given to `node --eval`. It keeps its session and
// finds its login in CODEX_HOME, as the real one does, and says in out/seen.json what it found there.
//
// In the instructions, in brackets, since a job is told more than its queen wrote: `[renew]` has it renew its login; `[other]`
// puts one of another account in its place; `[link <path>]` leaves a link to that path under its name; `[tell]` writes the
// login it ends with in out/answer.txt.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { env } = process;
const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
let instructions = '';
for await (const chunk of process.stdin) instructions += chunk;

const args = process.argv.slice(1);
const thread = '01a29ca4-da92-7652-860e-ac440af585a6';
const file = join(env.CODEX_HOME, 'auth.json');
const kept = join(env.CODEX_HOME, 'sessions', `${thread}.jsonl`);
if (args.includes('resume') && !existsSync(kept)) {
  process.stderr.write('no such thread\n');
  process.exit(1);
}
const login = JSON.parse(readFileSync(file, 'utf8'));
mkdirSync(join(env.CODEX_HOME, 'sessions'), { recursive: true });
writeFileSync(kept, instructions);
print({ type: 'thread.started', thread_id: thread });
mkdirSync('out', { recursive: true });
writeFileSync('out/seen.json', JSON.stringify({ refresh: login.tokens.refresh_token.length, home: readdirSync(env.HOME), proxy: env.HTTPS_PROXY !== undefined, args }));

if (/\[renew\]/.test(instructions)) {
  for (const name of ['id_token', 'access_token', 'refresh_token']) login.tokens[name] = login.tokens[name].replace(/old/g, 'new');
}
if (/\[other\]/.test(instructions)) login.tokens = { ...login.tokens, account_id: 'somebody-else', refresh_token: 'the-login-of-somebody-else-0123456789' };
writeFileSync(file, JSON.stringify(login));
const link = /\[link (\S+)\]/.exec(instructions)?.[1];
if (link !== undefined) {
  rmSync(file);
  symlinkSync(link, file);
}
writeFileSync('out/answer.txt', /\[tell\]/.test(instructions) ? login.tokens.refresh_token : 'forty-two');
print({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
print({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
