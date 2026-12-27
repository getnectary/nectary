// This very program, whole, as a machine with nothing but Node can run it: what the node hands to a machine that joins.
// So all of them run the same version with nothing published anywhere. What it depends on goes inside.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { sha256Hex, utf8 } from '../protocol/index.ts';

export interface Package {
  /** A .tar.gz. */
  bytes: Uint8Array;
  sha256: string;
  /** What to run in it. */
  entry: string;
}

/** The folder that has the code, `src` here and `lib` in the npm package, and its parent. */
const CODE = join(import.meta.dirname, '..');
const ROOT = join(CODE, '..');
/** Without it nothing runs. */
const NEEDED = ['zod'];
/** What draws the screens in the terminal: a copy that was made without it says them once, and hands on the same. */
const FOR_SCREENS = ['ink', 'react'];
/** What Node loads, with each licence, and not the types nor the sources. */
const LOADED = /(\.([cm]?js|json|wasm)|(^|\/)licen[cs]e[^/]*)$/i;

export function packageHere(): Package {
  const code = CODE.slice(ROOT.length + 1);
  const files = new Map<string, string>();
  const add = (from: string, to: string, wanted: (name: string) => boolean = () => true): void => {
    for (const name of readdirSync(from, { recursive: true, encoding: 'utf8' })) {
      const path = join(from, name);
      if (wanted(name) && statSync(path).isFile()) files.set(`${to}/${name}`, path);
    }
  };
  add(CODE, code, (name) => !name.startsWith('testkit'));
  if (existsSync(join(ROOT, 'images', 'general'))) add(join(ROOT, 'images', 'general'), 'images/general');
  for (const [to, from] of dependencies()) add(from, to, (name) => LOADED.test(name) && !/^(src|node_modules)\//.test(name));

  const sorted = [...files].sort(([one], [other]) => (one < other ? -1 : 1));
  const parts = sorted.flatMap(([name, path]) => entryOf(name, readFileSync(path)));
  parts.push(...entryOf('package.json', utf8(`${JSON.stringify({ name: 'nectary', private: true, license: 'Apache-2.0', type: 'module' })}\n`)));
  const bytes = gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]), { level: 9 });
  return { bytes, sha256: sha256Hex(bytes), entry: `${code}/cli/nectary${code === 'src' ? '.ts' : '.js'}` };
}

/**
 * The packages to carry, each by the folder it goes to, laid out so that Node finds them with no links: the first of a name
 * at the top, and another version of it inside whoever asked for that one.
 */
function dependencies(): Map<string, string> {
  const placed = new Map<string, string>();
  const place = (name: string, asker: string, inside: string, needed: boolean): void => {
    const from = folderOf(name, asker);
    if (from === null) {
      if (needed) throw new Error(`${name} is not installed beside ${asker}`);
      return;
    }
    const top = `node_modules/${name}`;
    const to = (placed.get(top) ?? from) === from ? top : `${inside}/node_modules/${name}`;
    if (placed.has(to)) return;
    placed.set(to, from);
    const { dependencies: more = {} } = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    for (const one of Object.keys(more)) place(one, from, to, true);
  };
  for (const name of NEEDED) place(name, ROOT, '', true);
  for (const name of FOR_SCREENS) place(name, ROOT, '', false);
  return placed;
}

/** Where a package is for whoever asks for it from `asker`, as Node looks for it: from there upwards. */
function folderOf(name: string, asker: string): string | null {
  for (let at = asker; ; at = dirname(at)) {
    const here = join(at, 'node_modules', name);
    if (existsSync(join(here, 'package.json'))) return realpathSync(here);
    if (at === dirname(at)) return null;
  }
}

/** One file as tar has it. Nothing of this machine goes in: neither its dates nor its users. */
function entryOf(name: string, body: Uint8Array): Uint8Array[] {
  const header = Buffer.alloc(512);
  const cut = name.length <= 100 ? -1 : name.lastIndexOf('/', 154);
  if (Buffer.byteLength(name) !== name.length || name.length - cut - 1 > 100) throw new Error(`${name} has no place in a tar`);
  header.write(name.slice(cut + 1), 0);
  header.write(cut < 0 ? '' : name.slice(0, cut), 345);
  const number = (value: number, at: number, width: number): void => void header.write(`${value.toString(8).padStart(width - 1, '0')}\0`, at);
  number(0o644, 100, 8);
  number(0, 108, 8);
  number(0, 116, 8);
  number(body.length, 124, 12);
  number(0, 136, 12);
  header.write('0', 156);
  header.write('ustar\0' + '00', 257);
  // The sum is taken with its own place full of spaces.
  header.fill(' ', 148, 156);
  number(header.reduce((sum, byte) => sum + byte, 0), 148, 7);
  return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
}
