#!/usr/bin/env node
// Stands in for an agent CLI in tests: replays a recording from test/recordings and does
// to out/ what the recorded turn did. What it does is set by $HOME/fake-claude.json, since the
// adapter gives the CLI nothing of the test's environment but HOME. Every call is logged to
// $HOME/calls.jsonl: argv, stdin, cwd.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.HOME;
const setup = JSON.parse(readFileSync(join(home, 'fake-claude.json'), 'utf8'));
const args = process.argv.slice(2);
// How each CLI says it: claude, codex, kimi.
const resumed = args.includes('--resume') || args.includes('resume') || args.some((arg) => arg.startsWith('--session='));

let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
appendFileSync(join(home, 'calls.jsonl'), JSON.stringify({ argv: args, stdin, cwd: process.cwd(), env: Object.keys(process.env).sort() }) + '\n');

const turn = resumed ? setup.followup : setup.first;
if (turn.out !== undefined) {
  mkdirSync('out', { recursive: true });
  writeFileSync(join('out', 'summary.md'), turn.out);
}
if (turn.stderr !== undefined) process.stderr.write(turn.stderr);
if (turn.recording !== undefined) process.stdout.write(readFileSync(turn.recording, 'utf8'));
process.exitCode = turn.code ?? 0;
