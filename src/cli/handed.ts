// What a node hands out besides its own program: the program and the script of each machine that sends work, given by
// that machine and named by what they are. A machine that joins by a line of hers gets hers, and checks it against the
// line, so the node can keep it from her and can give nothing in its place.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** A program and a script for each version and address in use; past that the one given longest ago goes. */
const KEPT = 32;
const NAME = /^[0-9a-f]{64}$/;

export interface Handed {
  /** `bytes` are known to be what `sha256` names. The same again changes nothing. */
  keep(sha256: string, bytes: Uint8Array): void;
  get(sha256: string): Uint8Array | null;
}

export function handedIn(folder: string): Handed {
  const names = (): string[] => {
    try {
      return readdirSync(folder).filter((name) => NAME.test(name));
    } catch {
      return [];
    }
  };
  return {
    keep: (sha256, bytes) => {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      // Whole or not there: it is read while it is written.
      const coming = join(folder, `.${sha256}.coming`);
      writeFileSync(coming, bytes, { mode: 0o600 });
      renameSync(coming, join(folder, sha256));
      const others = names().filter((name) => name !== sha256);
      const age = (name: string): number => statSync(join(folder, name)).mtimeMs;
      for (const name of others.sort((one, other) => age(other) - age(one)).slice(KEPT - 1)) rmSync(join(folder, name), { force: true });
    },
    get: (sha256) => {
      if (!NAME.test(sha256)) return null;
      try {
        return readFileSync(join(folder, sha256));
      } catch {
        return null;
      }
    },
  };
}
