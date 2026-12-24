// The line for a machine that is to work for a project, as the command and the page of the machine that sends make it.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readCode, proofOf } from '../../src/cli/invitation.ts';
import { givenIn, takeBack, takeJoined } from '../../src/cli/joined.ts';
import { installLine, installScript, programHere } from '../../src/cli/install.ts';
import { lendLine, type LendRequest } from '../../src/cli/lend-line.ts';
import { readConfig, saveConfig } from '../../src/cli/project-dir.ts';
import { sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { newKeyPair, SeededRandom } from '../../src/testkit/index.ts';
import { closeAll, world, type WorldOptions } from './page-world.ts';

const keys = new SeededRandom(9601);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const PINS = `sha256//${'A'.repeat(43)}=;sha256//${'b'.repeat(43)}=`;
const SHOWN = 'https://192.168.1.5:7443';
const dirs: string[] = [];

afterEach(async () => {
  await closeAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A node that takes what a machine that sends work gives it to hand out, and what it has of it. */
function keeping(pins: string | null = PINS) {
  const kept = new Map<string, Uint8Array>();
  return { kept, install: { pins, keep: (sha256: string, bytes: Uint8Array) => void kept.set(sha256, bytes) } };
}

async function office(options: WorldOptions = {}) {
  const w = await world({ projects: [project.id], donors: [] }, options);
  const dir = mkdtempSync(join(tmpdir(), 'nectary-lend-'));
  dirs.push(dir);
  saveConfig(dir, w.url, []);
  const line = (more: Partial<LendRequest> = {}) => lendLine({ dir, key: project, node: w.url, shown: SHOWN, request: 'one', forMs: 3_600_000, name: 'linux', ...more });
  return { ...w, dir, line };
}

describe('the line of a machine that lends itself', () => {
  it('the same request again is the same line and one invitation, also once the machine is in; another request is another', async () => {
    const w = await office({ install: keeping().install });
    const first = await w.line();
    expect(first).toMatchObject({ install: installLine(SHOWN, PINS, installScript(SHOWN, PINS, programHere()).sha256), alone: false });
    expect(await w.line()).toEqual(first);
    expect((await w.state()).invitations).toHaveLength(1);
    const given = givenIn(w.dir, 0);
    expect(given).toEqual([{ id: first.id, name: 'linux', until_ms: first.until_ms }]);
    // The secret is the machine's to carry: it is in no file of the project, nor is the token.
    const { token, secret } = readCode(first.code);
    expect(readFileSync(join(w.dir, 'joined.json'), 'utf8')).not.toMatch(new RegExp(`${token}|${secret}`));

    await w.donor(donor).session.join(token!, proofOf(secret!, donor.id));
    expect(await takeJoined(w.dir, w.url, project, 0)).toEqual([expect.stringContaining('linux')]);
    expect(readConfig(w.dir)!.donors).toEqual([donor.id]);
    expect((await w.line()).code).toBe(first.code);
    expect(givenIn(w.dir, 0)).toEqual([{ id: first.id, name: 'linux', donor: expect.stringMatching(/^[0-9a-f]+$/) }]);
    expect((await w.line({ request: 'two' })).id).not.toBe(first.id);
  });

  it('taken back, it brings nobody, and asking for it again does not bring it to life', async () => {
    const w = await office();
    const { id, code, install } = await w.line();
    expect(install).toBeNull();
    expect([takeBack(w.dir, id)?.changed, takeBack(w.dir, id)?.changed]).toEqual([true, false]);
    await w.line();
    expect(givenIn(w.dir, 0)).toEqual([]);
    const { token, secret } = readCode(code);
    await w.donor(donor).session.join(token!, proofOf(secret!, donor.id));
    expect(await takeJoined(w.dir, w.url, project, 0)).toEqual([]);
    expect(readConfig(w.dir)!.donors).toEqual([]);
  });

  it('what would be more than itself in a shell goes in no line, whether the node or the address says it', async () => {
    for (const pins of [`${PINS}'; id #`, '$(id)', 'sha256//x']) {
      const w = await office({ install: keeping(pins).install });
      expect((await w.line()).install, pins).toBeNull();
    }
    const w = await office({ install: keeping().install });
    for (const shown of ["https://a'b", 'https://a$(id)', 'https://a`id`b']) {
      if (URL.canParse(shown)) expect((await w.line({ shown })).install, shown).toBeNull();
    }
    expect((await w.line({ shown: 'https://127.0.0.1:7443' })).alone).toBe(true);
  });

  it('names by its sum the script of this very program, which the node was given and can only hand on', async () => {
    const { kept, install } = keeping();
    const w = await office({ install });
    const line = (await w.line()).install!;
    const program = programHere();
    const script = installScript(SHOWN, PINS, program);
    // The line has the sum of the script, the script that of the program, and the node has both and nothing else.
    expect(line).toMatch(new RegExp(`^sh -c '[^']+' ${SHOWN}/install/${script.sha256}$`));
    expect(line).toContain(`--pinnedpubkey "${PINS}"`);
    expect(script.text).toContain(`PACKAGE='${program.sha256}'`);
    expect(script.text.endsWith('\n') && !script.text.endsWith('\n\n')).toBe(true);
    expect([...kept.keys()].sort()).toEqual([program.sha256, script.sha256].sort());
    expect(sha256Hex(kept.get(script.sha256)!)).toBe(script.sha256);
    expect(Buffer.from(kept.get(program.sha256)!).equals(Buffer.from(program.bytes))).toBe(true);
    // Another address is another script, and so another line.
    expect((await w.line({ shown: 'https://node.example' })).install).toContain(installScript('https://node.example', PINS, program).sha256);
  });

  it('a node takes them twice as once, and not what is other than it is named, too much, or from a donor', async () => {
    const { kept, install } = keeping();
    const w = await office({ install });
    const put = (sha256: string, body: Uint8Array, as = project) => w.project(as).session.call({ method: 'PUT', path: `/v1/install/${sha256}`, body });
    const bytes = utf8('echo hello\n');
    await put(sha256Hex(bytes), bytes);
    await put(sha256Hex(bytes), bytes);
    expect([...kept.keys()]).toEqual([sha256Hex(bytes)]);
    await expect(put(sha256Hex(utf8('another')), bytes)).rejects.toMatchObject({ code: 'hash_mismatch' });
    await expect(put('nectary.tgz', bytes)).rejects.toMatchObject({ code: 'bad_request' });
    const large = new Uint8Array(4 * 1024 * 1024 + 1);
    await expect(put(sha256Hex(large), large)).rejects.toMatchObject({ code: 'too_large' });
    await expect(put(sha256Hex(bytes), bytes, donor)).rejects.toMatchObject({ code: 'forbidden' });
    expect([...kept.keys()]).toEqual([sha256Hex(bytes)]);
  });

  it('a node that hands out its own program alone gets none, and the line is the code alone', async () => {
    const w = await office({ install: { pins: PINS } });
    expect((await w.line()).install).toBeNull();
    const bytes = utf8('x');
    await expect(w.project(project).session.call({ method: 'PUT', path: `/v1/install/${sha256Hex(bytes)}`, body: bytes })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('only who is let in to the node is told how its program is fetched', async () => {
    const w = await office({ install: { pins: PINS } });
    await expect(w.project(donor).session.call({ method: 'GET', path: '/v1/install' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect((await office()).project(project).session.call({ method: 'GET', path: '/v1/install' })).rejects.toMatchObject({ code: 'not_found' });
  });
});
