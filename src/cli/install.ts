// How a machine with nothing on it joins: one line to paste, which gets a script from the node and runs it with an
// invitation. The script of a release, for a machine that knows no node, is made here too. And, once there, how the program
// that either left is called.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { isLoopback, type PageAnswer } from '../node/index.ts';
import { readAddress } from '../worker/index.ts';
import { NectaryError, sha256Hex, utf8 } from '../protocol/index.ts';
import { packageHere, type Package } from './package.ts';

/** What curl needs to know the node by its key, when nobody else vouches for its certificate. */
const curlFlags = (pins: string | null, quote: string): string => (pins === null ? '' : `k --pinnedpubkey ${quote}${pins}${quote}`);

export const PINS = /^sha256\/\/[A-Za-z0-9+/]{43}=(;sha256\/\/[A-Za-z0-9+/]{43}=)*$/;
/** An address that a shell reads as nothing but itself. */
const PLAIN = /^https:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const SUM = /^[0-9a-f]{64}$/;

/** The script that puts a program on a machine, as one address hands it out, and the sum that a line names it by. */
export interface InstallScript {
  text: string;
  sha256: string;
}

/**
 * The line, up to the code that goes at its end; null when that address is not one to paste in a shell. It names the
 * script by its sum and runs it only if that is what came: whoever made the line says what is installed, and the node
 * that hands it out does not.
 */
export function installLine(address: string, pins: string | null, script: string): string | null {
  const { url } = readAddress(address);
  if (!PLAIN.test(url) || !SUM.test(script)) return null;
  // The address is $0, and the sum is its last part. In a shell of its own, so that it is the same line in any of them.
  const checked = [
    `s=$(curl -sSf${curlFlags(pins, '"')} "$0")`,
    '&& [ "$(printf "%s\\n" "$s" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)" = "${0##*/}" ]',
    '|| { echo "nectary: the node did not give the script this line names: nothing was run" >&2; exit 1; };',
    'printf "%s\\n" "$s" | sh -s -- "$@"',
  ].join(' ');
  return `sh -c '${checked}' ${url}/install/${script}`;
}

/**
 * One of the scripts that install, with the part they share in its place, and the values in both. It ends in one line end
 * and no more: the line that checks a node's keeps it in a variable.
 */
function filled(name: string, values: Record<string, string>): InstallScript {
  const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8').trimEnd();
  const text = `${read(name).replace('@SHARED@', () => read('./install.sh')).replace(/@([A-Z]+)@/g, (_, key: string) => values[key]!)}\n`;
  return { text, sha256: sha256Hex(utf8(text)) };
}

/** As `origin` hands it out. */
export function installScript(origin: string, pins: string | null, program: Pick<Package, 'sha256' | 'entry'>): InstallScript {
  return filled('./install-node.sh', { ORIGIN: readAddress(origin).url, PACKAGE: program.sha256, ENTRY: program.entry, CURL: curlFlags(pins, "'") });
}

/** Where a release is served: as PLAIN, with a path. In plain http only to this machine, for a try. */
const BASE = /^(https?):\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?(?:\/[A-Za-z0-9._~%+@-]+)*$/;
const VERSION = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

/** The script for a machine that knows no node: `file` is the name of the program at `base`, whose certificate is checked as any other. */
export function publicScript(base: string, version: string, file: string, program: Pick<Package, 'sha256' | 'entry'>): InstallScript {
  const at = base.replace(/\/+$/, '');
  const [, scheme, host] = BASE.exec(at) ?? [];
  if (scheme === undefined || !URL.canParse(at) || (scheme === 'http' && !isLoopback(host!))) {
    throw new NectaryError('bad_request', `${base}: not where a release can be served: https://<host>/<path>, of letters, digits and . _ ~ % + @ -`);
  }
  if (!VERSION.test(version)) throw new NectaryError('bad_request', `${version}: not a version, such as 1.2.3`);
  // A public address may send on to where its files are, but never to a line that is less safe.
  return filled('./install-public.sh', { BASE: at, VERSION: version, PROGRAM: `${at}/${file}`, PACKAGE: program.sha256, ENTRY: program.entry, CURL: `L --proto '=${scheme}'` });
}

let made: Package | null = null;
/** Made once, when first asked for: it is the same for as long as this process runs the same code. */
export const programHere = (): Package => (made ??= packageHere());

/**
 * What a node hands out to anybody, by path: its own script and program, for the line of its page, and those that the
 * machines that send work gave it (`handed`). Each is named by its sum, so nothing here is taken on the node's word.
 */
export function installFiles(address: () => string | null, pins: string | null, handed: (sha256: string) => Uint8Array | null = () => null): (path: string) => PageAnswer | undefined {
  return (path) => {
    const sum = /^\/install\/([0-9a-f]{64})$/.exec(path)?.[1];
    if (sum === undefined) return undefined;
    const origin = address();
    if (origin !== null && installScript(origin, pins, programHere()).sha256 === sum) return { type: 'text/x-shellscript; charset=utf-8', body: installScript(origin, pins, programHere()).text };
    const bytes = programHere().sha256 === sum ? programHere().bytes : handed(sum);
    return bytes === null ? undefined : { type: 'application/octet-stream', body: bytes };
  };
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
