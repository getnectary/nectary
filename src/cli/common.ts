// What the three commands share: flags, the key file, and stopping on a signal.

import { existsSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { workerBoxFromSeed, keyPairFromSeed, NectaryError, queenSecretsFromSeed, toHex, type WorkerBox, type KeyPair, type QueenSecrets } from '../protocol/index.ts';
import type { Random } from '../ports.ts';
import { depthOn, folded, helpWords, refused } from './look.ts';

/** A command's flags as parseArgs takes them, each with what `--help` says of it. */
export type Options = Record<string, NonNullable<ParseArgsConfig['options']>[string] & { help: string; value?: string }>;

/** Another word a person may type for a flag: whoever has it in a script or a service goes on. */
const ALSO: Record<string, string> = { worker: 'donor', queen: 'project' };

/** The flags with the other word of each beside it, for parseArgs. */
export function bothWords<T extends NonNullable<ParseArgsConfig['options']>>(options: T): T {
  return { ...options, ...Object.fromEntries(Object.entries(ALSO).flatMap(([name, also]) => (name in options ? [[also, options[name]!]] : []))) };
}

/** What was given by either word, under the one name. */
export function oneWord<T extends object>(values: T): T {
  const given = { ...values } as Record<string, unknown>;
  for (const [name, also] of Object.entries(ALSO)) {
    const other = given[also];
    delete given[also];
    if (other === undefined) continue;
    const own = given[name];
    given[name] = Array.isArray(other) ? [...(Array.isArray(own) ? own : []), ...other] : own || other;
  }
  return given as unknown as T;
}

/** `width`: folds what each flag is said to do; without it, a flag is one line, for a program that looks for it. */
export function flagRows(options: Options, width?: number): string[] {
  const rows: Array<[string, string]> = Object.entries(options).map(([name, { value, help }]) => {
    const more = ALSO[name] === undefined ? help : `${help}. --${ALSO[name]}, the word before, is the same`;
    return [value === undefined ? `--${name}` : `--${name} ${value}`, more];
  });
  rows.push(['--help', 'print this and exit']);
  const wide = Math.max(...rows.map(([flag]) => flag.length));
  if (width === undefined) return rows.map(([flag, help]) => `  ${flag.padEnd(wide)}  ${help}`);
  const margin = ' '.repeat(wide + 4);
  return rows.flatMap(([flag, help]) => folded(help, margin, width).map((line, at) => (at === 0 ? `  ${flag.padEnd(wide)}  ${line.trimStart()}` : line)));
}

const usage = (command: string, options: Options): string => [`Usage: ${command} [flags]`, ...flagRows(options), ''].join('\n');

export function flags<T extends Options>(argv: string[], options: T, command: string) {
  // Looked for before parsing, so that no other flag, right or wrong, stands in its way.
  if (argv.includes('--help')) {
    // Written at once: the exit must not cut off what a pipe has not taken yet.
    writeSync(1, helpWords(usage(command, options), depthOn(process.stdout)));
    process.exit(0);
  }
  try {
    return oneWord(parseArgs({ args: argv, options: bothWords(options), strict: true, allowPositionals: false }).values);
  } catch (error) {
    // Some of parseArgs' messages run over several lines.
    fail((error instanceof Error ? error.message : String(error)).replaceAll('\n', ' '));
  }
}

/**
 * The key in `path`: 32 random bytes as hex, made on first start and readable by the owner only.
 * The file is the identity: losing it loses the key, sharing it shares the key.
 */
export function loadKey(path: string, random: Random): KeyPair {
  return loadIdentity(path, random).key;
}

/** What one key file gives: the key that signs, and what seals and opens with the same seed. */
export interface Identity {
  key: KeyPair;
  /** For a queen: seals its jobs and opens their results. */
  secrets: QueenSecrets;
  /** For a worker: opens the jobs sealed for it. */
  box: WorkerBox;
}

export function loadIdentity(path: string, random: Random): Identity {
  const seed = loadSeed(path, random);
  return { key: keyPairFromSeed(seed), secrets: queenSecretsFromSeed(seed), box: workerBoxFromSeed(seed) };
}

/** The bytes of a key file, made on first use. */
export function loadSeed(path: string, random: Random): Uint8Array {
  if (!existsSync(path)) writeFileSync(path, toHex(random.bytes(32)) + '\n', { mode: 0o600, flag: 'wx' });
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`${path}: others can read this key, and whoever has it is you: chmod 600 ${path}`);
  const hex = readFileSync(path, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`${path} is not a key file (64 hex digits)`);
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

/** Runs `stop` once on SIGINT or SIGTERM, then exits with 0, or 1 if stopping failed. */
export function onSignal(stop: () => Promise<void> | void): void {
  let stopping = false;
  const handler = (): void => {
    if (stopping) return;
    stopping = true;
    Promise.resolve()
      .then(stop)
      .then(
        () => process.exit(0),
        (error: unknown) => {
          process.stderr.write(`stop failed: ${String(error)}\n`);
          process.exit(1);
        },
      );
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
}

/**
 * A fault nobody caught ends the process, but never in silence: `before` gives the terminal back, so
 * that what is written after it can be read.
 */
export function onCrash(before: () => void): void {
  // Node hands it unhandled rejections too.
  process.on('uncaughtException', (error: unknown) => {
    try {
      before();
    } finally {
      const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
      writeSync(2, `nectary: stopped by a fault nobody caught\n${text}\n`);
      process.exit(1);
    }
  });
}

/** Whole or not at all: a program that runs may be reading it. */
export function writeJson(path: string, value: Record<string, unknown>): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

/** What a command takes, for whoever asked it for something else. */
export function failUsage(text: string): never {
  process.stderr.write(`${helpWords(text, depthOn(process.stderr))}\n`);
  process.exit(2);
}

export function fail(message: string): never {
  process.stderr.write(`${refused(message, depthOn(process.stderr))}\n`);
  process.exit(2);
}

/** Runs a command. What it was refused is for a person to read; anything else is a fault, and keeps its stack. */
export async function orFail(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (thrown) {
    if (!(thrown instanceof NectaryError)) throw thrown;
    fail(thrown.message);
  }
}

/** True when this module is the program node was started with, not an import. */
export function isMain(moduleUrl: string): boolean {
  return process.argv[1] !== undefined && new URL(moduleUrl).pathname === process.argv[1];
}
