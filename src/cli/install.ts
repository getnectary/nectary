// How a machine with nothing on it joins: one line to paste, which gets a script from the node and runs it with an
// invitation. And, once there, how the program that the script left is called.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { PageAnswer } from '../node/index.ts';
import { readAddress } from '../donor/index.ts';
import { packageHere, type Package } from './package.ts';

/** What curl needs to know the node by its key, when nobody else vouches for its certificate. */
const curlFlags = (pins: string | null): string => (pins === null ? '' : `k --pinnedpubkey '${pins}'`);

export const PINS = /^sha256\/\/[A-Za-z0-9+/]{43}=(;sha256\/\/[A-Za-z0-9+/]{43}=)*$/;
/** An address that a shell reads as nothing but itself. */
const PLAIN = /^https:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/** The line, up to the code that goes at its end; null when that address is not one to paste in a shell. */
export function installLine(address: string, pins: string | null): string | null {
  const { url } = readAddress(address);
  return PLAIN.test(url) ? `curl -sSf${curlFlags(pins)} ${url}/install | sh -s --` : null;
}

/** What the node hands out for it. `address`: where the machines are told to reach the node. */
export function installFiles(address: () => string | null, pins: string | null): Record<string, () => PageAnswer> {
  let made: Package | null = null;
  // Made once, when first asked for: it is the same for as long as this process runs the same code.
  const whole = (): Package => (made ??= packageHere());
  return {
    '/install': () => {
      const origin = address();
      const { sha256, entry } = whole();
      const text = origin === null ? "echo 'nectary: this node has not been told its address yet: say it on its page' >&2; exit 1\n" : scriptFor(readAddress(origin).url, pins, sha256, entry);
      return { type: 'text/x-shellscript; charset=utf-8', body: text };
    },
    '/install/nectary.tgz': () => ({ type: 'application/gzip', body: whole().bytes }),
  };
}

function scriptFor(origin: string, pins: string | null, sha256: string, entry: string): string {
  const values: Record<string, string> = { '@ORIGIN@': origin, '@PACKAGE@': sha256, '@ENTRY@': entry, '@CURL@': curlFlags(pins) };
  return readFileSync(new URL('./install.sh', import.meta.url), 'utf8').replace(/@(?:ORIGIN|PACKAGE|ENTRY|CURL)@/g, (name) => values[name]!);
}

/** The command that script left beside the `program` that runs, if it is what put it there. */
export function installedCommand(program: string): string | null {
  // <home>/app/src/cli/nectary.ts and <home>/bin/nectary
  const command = join(dirname(program), '..', '..', '..', 'bin', 'nectary');
  return existsSync(command) && existsSync(join(dirname(program), '..', '..', '.sum')) ? command : null;
}

/** How to call this program from a terminal of this machine, for the lines a person is told to run. */
export function calledHere(program: string, path = process.env.PATH ?? ''): string {
  const command = installedCommand(program);
  if (command === null || path.split(delimiter).some((dir) => dir !== '' && isLinkTo(join(dir, 'nectary'), command))) return 'nectary';
  return command.startsWith(`${homedir()}/`) && /^[\w./-]+$/.test(command) ? `~${command.slice(homedir().length)}` : `'${command.replaceAll("'", `'\\''`)}'`;
}

function isLinkTo(path: string, command: string): boolean {
  try {
    return realpathSync(path) === realpathSync(command);
  } catch {
    return false;
  }
}
