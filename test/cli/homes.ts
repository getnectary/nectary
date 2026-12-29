// `nectary` as a person runs it: real processes, each with a home of its own.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NECTARY = join(import.meta.dirname, '..', '..', 'src', 'cli', 'nectary.ts');

const dirs: string[] = [];
const running: ChildProcess[] = [];

/** Stops what was started here and takes the folders away. */
export function cleanUp(): void {
  for (const child of running.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) {
    endService(dir);
    // Where the installer puts one, when the folder is the home of a user.
    endService(join(dir, '.nectary'));
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The services that the commands of this home started, if any: they are nobody's children. */
export function endService(home: string): void {
  for (const name of ['queen', 'worker']) {
    const running = join(home, name, 'running.json');
    if (!existsSync(running)) continue;
    try {
      process.kill((json(running) as { pid: number }).pid, 'SIGKILL');
    } catch {
      // It ended by itself.
    }
  }
}

export function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nectary-setup-')));
  dirs.push(dir);
  return dir;
}

/**
 * A docker that answers, or one that does not: the outcome must not depend on this machine's. And a Claude Code
 * that only writes down what it is told, in `claude.txt`: that of whoever runs the tests is not to be changed.
 */
export function env(home: string, docker = false) {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'docker'), docker ? '#!/bin/sh\necho 29.0.0 linux\n' : '#!/bin/sh\necho no daemon >&2\nexit 1\n');
  chmodSync(join(bin, 'docker'), 0o755);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n[ -e '${home}/claude.txt' ] && { echo "MCP server $3 already exists in user config" >&2; exit 1; }\necho "$@" > '${home}/claude.txt'\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  // Any free port: the usual one may be that of whoever runs the tests.
  for (const name of ['queen', 'worker']) {
    // A home that has its worker by the other name still is to be found as it is.
    if (existsSync(join(home, name)) || (name === 'worker' && existsSync(join(home, 'donor')))) continue;
    mkdirSync(join(home, name), { mode: 0o700 });
    writeFileSync(join(home, name, `${name}.json`), '{"page":"127.0.0.1:0"}');
  }
  // Its skills go where Claude Code keeps its user's things: here, not in those of whoever runs the tests.
  return { ...process.env, NECTARY_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'), PATH: `${bin}:${process.env.PATH}` };
}

export function nectary(home: string, args: string[], { cwd = home, docker = false, program = NECTARY, more = {} as Record<string, string> } = {}) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [program, ...args], { cwd, env: { ...env(home, docker), ...more }, encoding: 'utf8', timeout: 20_000, input: '' });
  return { code: status, out: stdout, err: stderr };
}

export function up(home: string, args: string[], pattern: RegExp, program = NECTARY): Promise<{ child: ChildProcess; line: string; said: () => string }> {
  const child = spawn(process.execPath, [program, ...args], { cwd: home, env: env(home), stdio: ['ignore', 'pipe', 'pipe'] });
  running.push(child);
  return new Promise((resolve, reject) => {
    let said = '';
    const hear = (data: Buffer): void => {
      said += data.toString();
      const line = said.split('\n').find((candidate) => pattern.test(candidate));
      if (line !== undefined) resolve({ child, line, said: () => said });
    };
    child.stdout!.on('data', hear);
    child.stderr!.on('data', hear);
    child.on('exit', (code) => reject(new Error(`ended with ${code}: ${said}`)));
  });
}

export const json = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
export const codeIn = (text: string): string => /nectary2\.\S+/.exec(text)![0];
export const keyIn = (text: string): string => /ed25519:[\w-]+/.exec(text)![0];
