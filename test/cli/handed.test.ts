// What a node keeps to hand out for the machines that send work.

import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handedIn } from '../../src/cli/handed.ts';
import { installFiles, installScript, programHere } from '../../src/cli/install.ts';
import { sha256Hex, utf8 } from '../../src/protocol/index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'nectary-handed-')), 'handed');
  dirs.push(join(dir, '..'));
  return dir;
}

describe('what a node hands out', () => {
  it('keeps what it is given by its sum, the same twice as once, and has nothing by another name', () => {
    const dir = folder();
    const handed = handedIn(dir);
    const bytes = utf8('echo hello\n');
    expect(handed.get(sha256Hex(bytes))).toBeNull();
    handed.keep(sha256Hex(bytes), bytes);
    handed.keep(sha256Hex(bytes), bytes);
    expect(readdirSync(dir)).toEqual([sha256Hex(bytes)]);
    expect(Buffer.from(handed.get(sha256Hex(bytes))!).toString()).toBe('echo hello\n');
    // Started again over the same folder, it is still there.
    expect(handedIn(dir).get(sha256Hex(bytes))).not.toBeNull();
    for (const name of ['../door.json', `${sha256Hex(bytes)}/..`, 'x', '']) expect(handed.get(name), name).toBeNull();
  });

  it('lets go of what was given longest ago when it has too many', () => {
    const dir = folder();
    const handed = handedIn(dir);
    const sums = Array.from({ length: 34 }, (_, at) => {
      const bytes = utf8(`one ${at}`);
      handed.keep(sha256Hex(bytes), bytes);
      // Each a second after the one before, whatever the clock of the disk can tell apart.
      utimesSync(join(dir, sha256Hex(bytes)), 1_000 + at, 1_000 + at);
      return sha256Hex(bytes);
    });
    expect(readdirSync(dir)).toHaveLength(32);
    expect([handed.get(sums[0]!), handed.get(sums[1]!)]).toEqual([null, null]);
    expect(handed.get(sums[33]!)).not.toBeNull();
  });

  it('by path: its own script and program by their sums, those it was given, and nothing else', () => {
    const origin = 'https://192.168.1.5:7443';
    const given = utf8('of a machine that sends work');
    const files = installFiles(() => origin, null, (sha256) => (sha256 === sha256Hex(given) ? given : null));
    const own = installScript(origin, null, programHere());
    expect(files(`/install/${own.sha256}`)).toEqual({ type: 'text/x-shellscript; charset=utf-8', body: own.text });
    expect(files(`/install/${programHere().sha256}`)?.body).toBe(programHere().bytes);
    expect(files(`/install/${sha256Hex(given)}`)?.body).toBe(given);
    for (const path of ['/install', '/install/', '/install/nectary.tgz', `/install/${'0'.repeat(64)}`, `/install/${own.sha256}/x`, `/other/${own.sha256}`]) expect(files(path), path).toBeUndefined();
    // A node that has not been told its address has no script of its own, and still hands on what it was given.
    const untold = installFiles(() => null, null, (sha256) => (sha256 === sha256Hex(given) ? given : null));
    expect([untold(`/install/${own.sha256}`), untold(`/install/${sha256Hex(given)}`)?.body]).toEqual([undefined, given]);
  });
});
