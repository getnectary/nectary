#!/usr/bin/env node
// Nectary as the npm package @getnectary/cli, in dist/npm. It publishes nothing.
//
//   node scripts/npm-package.mjs <version> [--repository <url>] [--out <folder>]
//   npm pack ./dist/npm          to try it:  npm install -g ./getnectary-cli-<version>.tgz
//
// Node runs no TypeScript under node_modules, so the package carries src/ as JavaScript, file by file and with its
// comments. The repository's own package.json stays private: what is published is only what is written here.

import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { repository: { type: 'string' }, out: { type: 'string', default: join(ROOT, 'dist', 'npm') } },
});
const [version, ...more] = positionals;
if (version === undefined || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version) || more.length > 0) {
  console.error('usage: node scripts/npm-package.mjs <version> [--repository <url>] [--out <folder>]');
  process.exit(2);
}

// It is taken away and made again: only a folder that this script made, or none.
const out = resolve(values.out);
if (existsSync(out)) {
  const before = existsSync(join(out, 'package.json')) ? JSON.parse(readFileSync(join(out, 'package.json'), 'utf8')).name : undefined;
  if (before !== '@getnectary/cli') {
    console.error(`${out} is there and is not a package this script made: give another --out`);
    process.exit(2);
  }
  rmSync(out, { recursive: true });
}

/** Read as text by the donor and sent to a container (src/donor/docker-runner.ts): it goes as it is, too. */
const SENT_AS_TEXT = 'donor/relay.ts';

const compilerOptions = {
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.ESNext,
  verbatimModuleSyntax: true,
  rewriteRelativeImportExtensions: true,
};
const src = join(ROOT, 'src');
for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const from = join(entry.parentPath, entry.name);
  const name = from.slice(src.length + 1);
  if (name.startsWith('testkit/')) continue;
  const to = join(out, 'lib', name);
  mkdirSync(dirname(to), { recursive: true });
  if (!name.endsWith('.ts') || name === SENT_AS_TEXT) cpSync(from, to);
  if (name.endsWith('.ts')) {
    // A script for the browser beside a module of the same name would be lost under what the module becomes.
    if (existsSync(from.replace(/\.ts$/, '.js'))) {
      console.error(`src/${name} and its .js namesake would be one file in the package: rename one`);
      process.exit(2);
    }
    writeFileSync(to.replace(/\.ts$/, '.js'), ts.transpileModule(readFileSync(from, 'utf8'), { fileName: name, compilerOptions }).outputText);
  }
}
chmodSync(join(out, 'lib', 'cli', 'nectary.js'), 0o755);

cpSync(join(ROOT, 'images', 'general'), join(out, 'images', 'general'), { recursive: true });
cpSync(join(ROOT, 'docs'), join(out, 'docs'), { recursive: true });
for (const file of ['README.md', 'LICENSE']) cpSync(join(ROOT, file), join(out, file));

const { dependencies } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
writeFileSync(
  join(out, 'package.json'),
  `${JSON.stringify(
    {
      name: '@getnectary/cli',
      version,
      description: 'Hand jobs from your coding agent, or your terminal, to other machines you trust',
      license: 'Apache-2.0',
      homepage: 'https://getnectary.dev',
      type: 'module',
      bin: { nectary: 'lib/cli/nectary.js' },
      files: ['lib', 'images', 'docs'],
      engines: { node: '>=22.18' },
      keywords: ['agents', 'ai', 'claude-code', 'mcp', 'remote-build', 'orchestration', 'self-hosted', 'devtools'],
      ...(values.repository === undefined ? {} : { repository: { type: 'git', url: values.repository } }),
      dependencies,
    },
    null,
    2,
  )}\n`,
);
console.log(out);
