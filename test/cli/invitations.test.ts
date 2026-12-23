// Invitations for one machine: a token lets one key in to the node, once and for a time; the project learns
// which key came by its own, and need not take the node's word.

import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_OPEN_INVITATIONS, stateOf } from '../../src/cli/admitted.ts';
import { proofOf, readCode, secretFor } from '../../src/cli/invitation.ts';
import { askInvitation } from '../../src/cli/node-page.ts';
import { invitationId, joinInput, type Offer } from '../../src/node/index.ts';
import { toBase64Url, type KeyId } from '../../src/protocol/index.ts';
import { newKeyPair, SeededRandom, T0, type TestKey } from '../../src/testkit/index.ts';
import { closeAll, refusal, world, type WorldOptions } from './page-world.ts';

const keys = new SeededRandom(8701);
const project = newKeyPair(keys);
const otherProject = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);
const HOUR = 3_600_000;
const OFFER: Offer = { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: {}, projects: [project.id], free_slots: 1 };

afterEach(closeAll);

async function office(options: WorldOptions = {}) {
  const w = await world({ projects: [project.id, otherProject.id], donors: [] }, options);
  const random = new SeededRandom(87);
  return {
    ...w,
    ask: (of: KeyId = project.id, forMs = HOUR) => askInvitation(w.access, random, of, forMs),
    join: (key: TestKey, token: string, proof?: string) => w.donor(key).session.join(token, proof),
    post: (body: unknown) => fetch(`${w.url}/v1/auth/join`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
  };
}

describe('a token', () => {
  it('lets one key in at once, with nobody at the node, and no second key', async () => {
    const w = await office();
    const { token } = await w.ask();
    await expect(w.donor(donorA).claim('a0', OFFER)).rejects.toEqual(refusal('forbidden'));
    await w.join(donorA, token);
    expect(await w.donor(donorA).claim('a1', OFFER)).toMatchObject({ lease: null });
    await expect(w.join(donorB, token)).rejects.toThrow('used by another machine');
    await expect(w.donor(donorB).claim('b1', OFFER)).rejects.toEqual(refusal('forbidden'));
    expect(w.listed().donors).toEqual([donorA.id]);
    expect((await w.state()).invitations).toEqual([expect.objectContaining({ state: 'used', used_by: donorA.id, used_ms: T0 })]);
    expect(w.said).toEqual([expect.stringMatching(/^invitation \w{8} given/), expect.stringContaining(donorA.id)]);
  });

  it('shown twice by the same key gets the same answer and changes nothing; but it brings back no key that was blocked', async () => {
    const w = await office();
    const { token } = await w.ask();
    await w.join(donorA, token);
    const before = readFileSync(w.file, 'utf8');
    await w.clock.advanceAsync(2 * HOUR);
    await w.join(donorA, token);
    expect(readFileSync(w.file, 'utf8')).toBe(before);
    await w.change('block', 'donor', donorA.id);
    await expect(w.join(donorA, token)).rejects.toThrow('taken out since');
    expect(w.listed().donors).toEqual([]);
  });

  it('is refused past its time, once taken back, and once its project is out of the node', async () => {
    const w = await office();
    const [late, back, out] = [await w.ask(), await w.ask(project.id, 24 * HOUR), await w.ask(otherProject.id, 24 * HOUR)];
    await w.clock.advanceAsync(HOUR);
    await expect(w.join(donorA, late.token)).rejects.toThrow('past its time');
    expect(await w.invite({ action: 'take_back', id: back.id })).toEqual({ changed: true });
    expect(await w.invite({ action: 'take_back', id: back.id })).toEqual({ changed: false });
    await expect(w.join(donorA, back.token)).rejects.toThrow('taken back');
    await w.change('block', 'project', otherProject.id);
    await expect(w.join(donorA, out.token)).rejects.toThrow('no longer let in');
    expect(w.listed().donors).toEqual([]);
  });

  it('is good only with a signature of the key it lets in, made for this node, and is not used up by a wrong one', async () => {
    const w = await office();
    const { token } = await w.ask();
    const signed = (key: TestKey, origin: string) => ({ key: donorA.id, token, sig: toBase64Url(key.sign(joinInput(token, origin))) });
    for (const body of [signed(donorB, w.url), signed(donorA, 'https://other.example')]) {
      const answer = await w.post(body);
      expect([answer.status, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([400, 'bad_signature']);
    }
    expect(w.listed().donors).toEqual([]);
    await w.join(donorA, token);
    expect(w.listed().donors).toEqual([donorA.id]);
  });

  it('a wrong one costs what a refused session does: nothing kept, nobody waiting, a small body; and a good one still works among them', async () => {
    const w = await office();
    const { token } = await w.ask();
    const before = readFileSync(w.file, 'utf8');
    const random = new SeededRandom(5);
    const wrong = () => w.post({ key: donorB.id, token: toBase64Url(random.bytes(32)), sig: 'A'.repeat(86) });
    const answers: Response[] = [];
    for (let round = 0; round < 5; round += 1) answers.push(...(await Promise.all(Array.from({ length: 40 }, wrong))));
    expect(new Set(answers.map((answer) => answer.status))).toEqual(new Set([403]));
    expect(((await answers[0]!.json()) as { error: { message: string } }).error.message).toContain('no such invitation');
    expect((await w.post('x'.repeat(5_000))).status).toBe(413);
    expect(readFileSync(w.file, 'utf8')).toBe(before);
    expect(await w.state()).toMatchObject({ waiting: [], strangers: { minute: 200, total: 200 } });
    await w.join(donorA, token);
    expect(w.listed().donors).toEqual([donorA.id]);
  });

  it('not used yet is still good after the node starts again, and a used one still used', async () => {
    const before = await office();
    const [first, second] = [await before.ask(), await before.ask()];
    await before.join(donorA, first.token);
    const w = await office({ after: before });
    await expect(w.join(donorB, first.token)).rejects.toThrow('used by another machine');
    await w.join(donorB, second.token);
    expect(w.listed().donors).toEqual([donorA.id, donorB.id]);
  });

  it('is nowhere at the node, used or not: neither in its file, nor its log, nor its page', async () => {
    const w = await office();
    const { token } = await w.ask();
    const everything = async () => [readFileSync(w.file, 'utf8'), w.said.join('\n'), JSON.stringify(await w.state())].join('\n');
    expect(await everything()).not.toContain(token);
    await w.join(donorA, token);
    expect(await everything()).not.toContain(token);
  });
});

describe('giving them', () => {
  it('the same one sent twice is one, for the project it was first given for, and only for one the node lets in', async () => {
    const w = await office();
    const give = { action: 'give' as const, id: invitationId('t'), project: project.id, for_ms: HOUR };
    expect(await w.invite(give)).toEqual({ changed: true });
    expect(await w.invite({ ...give, for_ms: 5 * HOUR })).toEqual({ changed: false });
    expect(w.listed().invitations).toEqual([{ id: give.id, project: project.id, given_ms: T0, until_ms: T0 + HOUR }]);
    await expect(w.invite({ ...give, project: otherProject.id })).rejects.toThrow('another project');
    await expect(w.ask(donorA.id)).rejects.toThrow('not let in to this node');
    await expect(w.invite({ ...give, id: invitationId('u'), for_ms: 31 * 24 * HOUR })).rejects.toThrow('for_ms');
    await expect(w.invite({ action: 'take_back', id: invitationId('u') })).rejects.toThrow('no such invitation');
  });

  it('there is an end to those not used, and those long over go', async () => {
    const w = await office();
    for (let given = 0; given < MAX_OPEN_INVITATIONS; given += 1) await w.ask();
    await expect(w.ask()).rejects.toThrow('take some back');
    await w.clock.advanceAsync(HOUR);
    await w.ask();
    expect(w.listed().invitations).toHaveLength(MAX_OPEN_INVITATIONS + 1);
    await w.clock.advanceAsync(31 * 24 * HOUR);
    await w.ask();
    expect(w.listed().invitations.map((one) => stateOf(one, w.clock.nowMs()))).toEqual(['open']);
  });

  it('one that was used is not taken back: its donor is blocked instead', async () => {
    const w = await office();
    const { id, token } = await w.ask();
    await w.join(donorA, token);
    await expect(w.invite({ action: 'take_back', id })).rejects.toThrow('block that donor');
  });

  it('with the keys given as flags there are none, and a token is refused', async () => {
    const w = await office({ flags: true });
    await expect(w.ask()).rejects.toThrow('--admitted');
    await expect(w.join(donorA, 'a'.repeat(43))).rejects.toThrow('gives no invitations');
  });

  it('a file its owner left half edited is not touched, the operator is told, and the token is still good after', async () => {
    const w = await office();
    const { token } = await w.ask();
    const good = readFileSync(w.file, 'utf8');
    writeFileSync(w.file, good.slice(0, -5));
    await expect(w.join(donorA, token)).rejects.toEqual(refusal('unavailable'));
    expect(readFileSync(w.file, 'utf8')).toBe(good.slice(0, -5));
    expect(w.said.at(-1)).toContain('could not be changed');
    writeFileSync(w.file, good);
    await w.join(donorA, token);
    expect(w.listed().donors).toEqual([donorA.id]);
  });
});

describe('a node set to take invited keys only', () => {
  it('refuses the others and shows nobody waiting, whoever they are; a token still lets in', async () => {
    const w = await office({ invitedOnly: true });
    await expect(w.donor(donorB).claim('b1', OFFER)).rejects.toEqual(refusal('forbidden'));
    expect(await w.state()).toMatchObject({ waiting: [], invited_only: true, strangers: { total: 1 } });
    expect((await w.browser()).at('waiting').textContent).toContain('no invitation is refused');
    await w.join(donorA, (await w.ask()).token);
    expect(await w.donor(donorA).claim('a1', OFFER)).toMatchObject({ lease: null });
  });
});

describe('who came by a project’s invitations', () => {
  it('is told to that project only, with a proof the node could not have made, until the node blocks that key', async () => {
    const w = await office();
    const { id, token } = await w.ask();
    const secret = secretFor(project, id);
    await w.join(donorA, token, proofOf(secret, donorA.id));
    const joined = await w.project(project).joined();
    expect(joined).toEqual([{ id, donor: donorA.id, at_ms: T0, proof: proofOf(secretFor(project, id), donorA.id) }]);
    expect(await w.project(otherProject).joined()).toEqual([]);
    // What a node that lies could show: the proof of one key for another, or that of another invitation.
    expect(proofOf(secret, donorB.id)).not.toBe(joined[0]!.proof);
    expect(proofOf(secretFor(project, invitationId('x')), donorA.id)).not.toBe(joined[0]!.proof);
    expect(proofOf(secretFor(otherProject, id), donorA.id)).not.toBe(joined[0]!.proof);
    expect([readFileSync(w.file, 'utf8'), w.said.join()].join()).not.toContain(secret);
    await w.change('block', 'donor', donorA.id);
    expect(await w.project(project).joined()).toEqual([]);
  });

  it('one that came with no proof is told as such', async () => {
    const w = await office();
    await w.join(donorA, (await w.ask()).token);
    expect((await w.project(project).joined())[0]).not.toHaveProperty('proof');
  });
});

describe('from the page', () => {
  it('a click makes one, shown once and good for the machine that uses it; another takes it back', async () => {
    const w = await office({ publicUrl: 'https://node.example' });
    const page = await w.browser();
    /** The code shown with a token, if one is. */
    const shown = () =>
      page
        .at('projects')
        .all()
        .filter((one) => one.className === 'code')
        .map((one) => readCode(String(one.children[0]).replace('nectary join ', '')))
        .find((code) => code.token !== undefined);
    expect(shown()).toBeUndefined();
    await page.at(`invite ${project.id}`).fire('click');
    const { node, project: of, token } = shown()!;
    expect({ node, of }).toEqual({ node: 'https://node.example', of: project.id });
    expect((await w.state()).invitations).toEqual([expect.objectContaining({ id: invitationId(token!), state: 'open', until_ms: T0 + HOUR })]);
    await w.join(donorA, token!);
    await page.refresh();
    expect(shown()).toBeUndefined();
    expect(page.at('invitations').textContent).toContain(`by ${donorA.id}`);

    await page.at(`invite ${otherProject.id}`).fire('click');
    const second = (await w.state()).invitations[0]!;
    await page.at(`take-back ${second.id}`).fire('click');
    expect((await w.state()).invitations[0]).toMatchObject({ id: second.id, state: 'taken back' });
    expect(shown()).toBeUndefined();
  });
});
