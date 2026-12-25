#!/usr/bin/env node
// What a public address serves for `curl -fsSL <address>/install.sh | sh`, in dist/release. It publishes nothing and
// reaches no network.
//
//   node scripts/release.mjs <version> --base <https url where the files will be served> [--out <folder>]
//
// The script names the program by its address and its sum, so the files of one run go together. What is in the folder from
// another version stays: whoever took the script before may still ask for its program.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { programHere, publicScript } from '../src/cli/install.ts';

const USAGE = 'usage: node scripts/release.mjs <version> --base <https url where the files will be served> [--out <folder>]';

/** @returns {never} */
function refuse(text) {
  console.error(text);
  process.exit(2);
}

function given() {
  try {
    return parseArgs({ allowPositionals: true, options: { base: { type: 'string' }, out: { type: 'string', default: join(import.meta.dirname, '..', 'dist', 'release') } } });
  } catch (error) {
    return refuse(`${error.message}\n${USAGE}`);
  }
}

const { values, positionals } = given();
const [version, ...more] = positionals;
if (version === undefined || values.base === undefined || more.length > 0) refuse(USAGE);

const program = programHere();
const name = `nectary-${version}.tar.gz`;
let script;
try {
  script = publicScript(values.base, version, name, program);
} catch (error) {
  refuse(`${error.message}\n${USAGE}`);
}

const out = resolve(values.out);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, name), program.bytes);
writeFileSync(join(out, 'install.sh'), script.text);
// As sha256sum writes it, so that `sha256sum -c SHA256SUMS` reads it.
writeFileSync(join(out, 'SHA256SUMS'), `${script.sha256}  install.sh\n${program.sha256}  ${name}\n`);
console.log(out);
