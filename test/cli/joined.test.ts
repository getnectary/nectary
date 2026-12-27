// Which donors a project takes by itself: those that prove they had its code, and nobody the node puts in.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { proofOf, secretFor } from '../../src/cli/invitation.ts';
import { namesIn, newcomers, noteGiven, takeBack, takeJoined } from '../../src/cli/joined.ts';
import { prepareDir, readConfig, saveConfig } from '../../src/cli/project-dir.ts';
import { invitationId } from '../../src/node/index.ts';
import { newKeyPair, SeededRandom, T0 } from '../../src/testkit/index.ts';
import { closeAll, world } from './page-world.ts';

const HOUR = 3_600_000;
const LINUX = 'x'.repeat(43);
const keys = new SeededRandom(41);
const [project, otherProject, donorA, donorB] = [newKeyPair(keys), newKeyPair(keys), newKeyPair(keys), newKeyPair(keys)];

const dirs: string[] = [];
afterEach(async () => {
  await closeAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project on a node, with one invitation out for a machine it calls linux. */
async function invited() {
  const w = await world({ projects: [project.id, otherProject.id], donors: [] });
  const dir = mkdtempSync(join(tmpdir(), 'nectary-joined-'));
  dirs.push(dir);
  prepareDir(dir);
  saveConfig(dir, w.url, []);
  const id = invitationId(LINUX);
  noteGiven(dir, { id, until_ms: T0 + HOUR, name: 'linux' });
  await w.project(project).invite(id, HOUR, 'linux');
  return {
    w,
    dir,
    id,
    look: (nowMs = T0) => takeJoined(dir, w.url, project, nowMs),
    donors: () => readConfig(dir)!.donors,
    pending: () => (JSON.parse(readFileSync(join(dir, 'joined.json'), 'utf8')) as { given: unknown[] }).given,
  };
}

describe('a donor that came by an invitation of the project', () => {
  it('is taken with nobody asked, told once, and called by the name it was invited by', async () => {
    const p = await invited();
    expect(await p.look()).toEqual([]);
    await p.w.donor(donorA).session.join(LINUX, proofOf(secretFor(project, p.id), donorA.id));
    expect(await p.look()).toEqual([expect.stringMatching(/^linux, worker \w{12}, joined with invitation/)]);
    expect(await p.look()).toEqual([]);
    expect(p.donors()).toEqual([donorA.id]);
    expect(namesIn(p.dir)).toEqual({ [donorA.id]: 'linux' });
    expect(p.pending()).toEqual([]);
  });

  it('is not taken on the word of the node: with no proof, a made up one, that of another key or of another project', async () => {
    // The node knows the token's hash, sees the token when it is used and every proof it was ever shown.
    const right = proofOf(secretFor(project, invitationId(LINUX)), donorA.id);
    for (const proof of [undefined, proofOf('guess', donorB.id), right, proofOf(secretFor(otherProject, invitationId(LINUX)), donorB.id)]) {
      const p = await invited();
      await p.w.donor(donorB).session.join(LINUX, proof);
      expect(await p.w.project(project).joined()).toHaveLength(1);
      expect(await p.look()).toEqual([]);
      expect(p.donors()).toEqual([]);
      await closeAll();
    }
  });

  it('that the project took out does not come back by itself', async () => {
    const p = await invited();
    await p.w.donor(donorA).session.join(LINUX, proofOf(secretFor(project, p.id), donorA.id));
    await p.look();
    saveConfig(p.dir, p.w.url, []);
    noteGiven(p.dir, { id: invitationId('one more'), until_ms: T0 + HOUR });
    expect(await p.look()).toEqual([]);
    expect(p.donors()).toEqual([]);
  });

  it('is looked for until its invitation is over, and the node is not asked after that', async () => {
    const p = await invited();
    await p.look(T0 + HOUR);
    expect(p.pending()).toHaveLength(1);
    await p.look(T0 + 3 * HOUR);
    expect(p.pending()).toEqual([]);
    await closeAll();
    expect(await p.look()).toEqual([]);
  });

  it('is not taken by an invitation that was taken back, by hand or by itself, and taking it back twice is once', async () => {
    const p = await invited();
    expect(takeBack(p.dir, 'no')).toBeNull();
    expect(takeBack(p.dir, '')).toBeNull();
    expect(takeBack(p.dir, p.id.slice(0, 8))).toEqual({ id: p.id, changed: true });
    expect(takeBack(p.dir, p.id.slice(0, 8))).toEqual({ id: p.id, changed: false });
    expect(p.pending()).toEqual([]);
    await p.w.donor(donorA).session.join(LINUX, proofOf(secretFor(project, p.id), donorA.id));
    // Another one is out, so the node is asked.
    noteGiven(p.dir, { id: invitationId('one more'), until_ms: T0 + HOUR });
    expect(await p.look()).toEqual([]);
    expect(await newcomers(p.dir, p.w.url, project)).toEqual([]);
    expect(p.donors()).toEqual([]);
  });

  it('is not taken once the invitation is over, whatever the node says, nor by one the project has no note of', async () => {
    const p = await invited();
    await p.w.donor(donorA).session.join(LINUX, proofOf(secretFor(project, p.id), donorA.id));
    noteGiven(p.dir, { id: invitationId('one more'), until_ms: T0 + 9 * HOUR });
    expect(await p.look(T0 + 3 * HOUR)).toEqual([]);
    expect(p.donors()).toEqual([]);
    const q = await invited();
    await q.w.project(project).invite(invitationId('y'.repeat(43)), HOUR);
    await q.w.donor(donorB).session.join('y'.repeat(43), proofOf(secretFor(project, invitationId('y'.repeat(43))), donorB.id));
    expect(await q.look()).toEqual([]);
    expect(q.donors()).toEqual([]);
  });

  it('is still looked for after a time when the node did not answer', async () => {
    const p = await invited();
    await closeAll();
    await expect(p.look(T0 + 3 * HOUR)).rejects.toThrow();
    expect(p.pending()).toHaveLength(1);
  });
});
