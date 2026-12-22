// What the three commands share: flags, the key file, and stopping on a signal.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { keyPairFromSeed, toHex, type KeyPair } from '../protocol/index.ts';
import type { Random } from '../ports.ts';

export function flags<T extends NonNullable<ParseArgsConfig['options']>>(argv: string[], options: T) {
  return parseArgs({ args: argv, options, strict: true, allowPositionals: false }).values;
}

/**
 * The key in `path`: 32 random bytes as hex, made on first start and readable by the owner only.
 * The file is the identity: losing it loses the key, sharing it shares the key.
 */
export function loadKey(path: string, random: Random): KeyPair {
  if (!existsSync(path)) writeFileSync(path, toHex(random.bytes(32)) + '\n', { mode: 0o600, flag: 'wx' });
  const hex = readFileSync(path, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`${path} is not a key file (64 hex digits)`);
  return keyPairFromSeed(new Uint8Array(Buffer.from(hex, 'hex')));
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

export function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

/** True when this module is the program node was started with, not an import. */
export function isMain(moduleUrl: string): boolean {
  return process.argv[1] !== undefined && new URL(moduleUrl).pathname === process.argv[1];
}
