// Rules of the codebase that a reviewer would otherwise have to remember. If one of these fails,
// do not change the test: move the code.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', 'src');

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : path.endsWith('.ts') ? [path] : [];
  });
}

const sources = filesUnder(SRC).map((path) => ({
  name: relative(SRC, path).split(sep).join('/'),
  // Comments may mention anything.
  code: readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''),
}));

function imports(code: string): string[] {
  return [...code.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((match) => match[1] as string);
}

/** Top folder of a source file, or of the file a relative import points to. */
function area(fromFile: string, specifier?: string): string {
  const parts = fromFile.split('/').slice(0, -1);
  for (const step of (specifier ?? '').split('/')) {
    if (step === '..') parts.pop();
    else if (step !== '.' && step !== '') parts.push(step);
  }
  return specifier === undefined ? (fromFile.split('/')[0] as string) : (parts[0] as string);
}

describe('architecture', () => {
  it('reads the real clock and the real random source only in src/runtime', () => {
    const forbidden = /\bDate\.now\b|\bnew Date\b|\bMath\.random\b|\bsetTimeout\b|\bsetInterval\b|\brandomBytes\b|\brandomUUID\b|\bperformance\.now\b/;
    const offenders = sources.filter((file) => !file.name.startsWith('runtime/') && forbidden.test(file.code));
    expect(offenders.map((file) => file.name)).toEqual([]);
  });

  it('keeps protocol/ pure: it imports only itself, node:crypto and zod', () => {
    const offenders = sources
      .filter((file) => file.name.startsWith('protocol/'))
      .flatMap((file) =>
        imports(file.code)
          .filter((specifier) =>
            specifier.startsWith('.') ? area(file.name, specifier) !== 'protocol' : !['node:crypto', 'zod'].includes(specifier),
          )
          .map((specifier) => `${file.name} imports ${specifier}`),
      );
    expect(offenders).toEqual([]);
  });

  it('lets no production code import the test kit', () => {
    const offenders = sources
      .filter((file) => !file.name.startsWith('testkit/'))
      .flatMap((file) =>
        imports(file.code)
          .filter((specifier) => specifier.startsWith('.') && area(file.name, specifier) === 'testkit')
          .map((specifier) => `${file.name} imports ${specifier}`),
      );
    expect(offenders).toEqual([]);
  });

  it('reaches into another folder only through its index.ts or through ports.ts', () => {
    const offenders = sources.flatMap((file) =>
      imports(file.code)
        .filter((specifier) => specifier.startsWith('.'))
        .filter((specifier) => {
          const target = area(file.name, specifier);
          const sameArea = target === area(file.name) && file.name.includes('/');
          return !sameArea && !specifier.endsWith('/index.ts') && !specifier.endsWith('ports.ts');
        })
        .map((specifier) => `${file.name} imports ${specifier}`),
    );
    expect(offenders).toEqual([]);
  });

  it('has no vendor SDK among its dependencies', () => {
    const manifest = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(['ink', 'react', 'zod']);
  });
});
