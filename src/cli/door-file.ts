// What a page that is open to a network has to know when it starts again: its password, as its hash, the addresses other
// machines were told, and the certificate that browsers were shown. Beside the other files of a node or of a worker, and for
// its owner only.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { browserCertificate, type KeptPassword } from '../node/index.ts';
import { writeJson } from './common.ts';

export const DOOR_FILE = 'door.json';
/** A machine that was given an address before goes on using it: this many are still answered. */
const MAX_ADDRESSES = 10;

const count = z.number().int().positive();
const Schema = z.object({
  password: z.object({ salt: z.string(), hash: z.string(), n: count, r: count, p: count }).optional(),
  /** The last one is what new machines are told. */
  addresses: z.array(z.string()).default([]),
});
type Told = z.infer<typeof Schema>;

export class DoorFile {
  private readonly path: string;
  private told: Told;

  constructor(path: string) {
    this.path = path;
    if (!existsSync(path)) this.told = { addresses: [] };
    else {
      try {
        this.told = Schema.parse(JSON.parse(readFileSync(path, 'utf8')));
      } catch {
        throw new Error(`${path}: not what is written there. Delete it and start again: the page asks for a new password`);
      }
    }
  }

  get password(): KeptPassword | null {
    return this.told.password ?? null;
  }

  get addresses(): readonly string[] {
    return this.told.addresses;
  }

  keep(password: KeptPassword | null): void {
    const { password: _before, ...rest } = this.told;
    this.write({ ...rest, ...(password === null ? {} : { password }) });
  }

  /** The address new machines are told from now on. False when it was that one already. */
  tell(address: string): boolean {
    if (this.told.addresses.at(-1) === address) return false;
    this.write({ ...this.told, addresses: [...this.told.addresses.filter((one) => one !== address), address].slice(-MAX_ADDRESSES) });
    return true;
  }

  private write(told: Told): void {
    writeJson(this.path, told);
    this.told = told;
  }
}

/** The certificate browsers are shown, the same at every start: one that was told to go on remembers it. */
export function browserOf(seed: Uint8Array, path: string): { cert: string; key: string } {
  const made = browserCertificate(seed, existsSync(path) ? readFileSync(path, 'utf8') : undefined);
  if (!existsSync(path) || readFileSync(path, 'utf8') !== made.cert) writeFileSync(path, made.cert, { mode: 0o600 });
  return made;
}
