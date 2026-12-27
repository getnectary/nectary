// A machine that comes with no code: it asks, says what it is called and for a donor whom it works for, and a person
// lets it in. The node carries what each says and decides for neither.

import { afterEach, describe, expect, it } from 'vitest';
import { stateLines } from '../../src/cli/node-page.ts';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { HttpNodeLink } from '../../src/donor/index.ts';
import { fingerprint, type KeyId } from '../../src/protocol/index.ts';
import { newKeyPair, SeededRandom } from '../../src/testkit/index.ts';
import { closeAll, refusal, world } from './page-world.ts';

const keys = new SeededRandom(9101);
const [queen, other, donor, stranger] = [newKeyPair(keys), newKeyPair(keys), newKeyPair(keys), newKeyPair(keys)];

afterEach(closeAll);

const asks = (url: string, key: typeof queen, role: 'project' | 'donor', said: { name?: string; for?: string }) =>
  role === 'project' ? new HttpProjectLink({ url, key, asks: said }).workers() : new HttpNodeLink({ url, key, asks: said }).session.call({ method: 'GET', path: '/v1/queens' });

describe('a key that asks to be let in', () => {
  it('is shown with what it says of itself, let in under that name by a person, and the same again changes nothing', async () => {
    const w = await world({ projects: [queen.id], donors: [] });
    await expect(asks(w.url, stranger, 'project', { name: 'laptop' })).rejects.toEqual(refusal('forbidden'));
    await expect(asks(w.url, donor, 'donor', { name: 'linux', for: 'laptop' })).rejects.toEqual(refusal('forbidden'));
    const { waiting } = await w.state();
    expect(waiting).toHaveLength(2);
    expect(waiting).toEqual(expect.arrayContaining([expect.objectContaining({ key: donor.id, role: 'donor', called: 'linux', for: 'laptop' }), expect.objectContaining({ key: stranger.id, role: 'project', called: 'laptop' })]));
    expect(stateLines(await w.state()).join('\n')).toContain(`worker linux, ${fingerprint(donor.id)}, to work for laptop`);

    const letIn = (key: KeyId, role: 'project' | 'donor', name: string) => w.letIn(role, key, name);
    expect(await letIn(stranger.id, 'project', 'laptop')).toEqual({ changed: true });
    expect(await letIn(stranger.id, 'project', 'laptop')).toEqual({ changed: false });
    expect(await letIn(donor.id, 'donor', 'linux')).toEqual({ changed: true });
    expect(w.listed()).toMatchObject({ projects: [queen.id, stranger.id], donors: [donor.id], names: { [stranger.id]: 'laptop', [donor.id]: 'linux' } });
    expect((await w.state()).waiting).toEqual([]);
    expect(await asks(w.url, stranger, 'project', { name: 'laptop' })).toEqual([]);
  });

  it('gets no name that another key has, and what it says is of a name and nothing else', async () => {
    const w = await world({ projects: [queen.id], donors: [] });
    await w.letIn('project', stranger.id, 'laptop');
    await w.letIn('project', other.id, 'laptop');
    expect(w.listed().names).toEqual({ [stranger.id]: 'laptop' });
    for (const said of [{ name: 'a b' }, { name: 'x'.repeat(41) }, { for: 'a\u001b[2J' }]) {
      await expect(asks(w.url, donor, 'donor', said)).rejects.toEqual(refusal('bad_request'));
    }
    expect((await w.state()).waiting).toEqual([]);
  });

  it('is told that the node lets in by invitation only, and is not shown there', async () => {
    const w = await world({ projects: [], donors: [] }, { invitedOnly: true });
    await expect(asks(w.url, stranger, 'project', { name: 'laptop' })).rejects.toMatchObject({ code: 'forbidden', details: { invited_only: true } });
    expect((await w.state()).waiting).toEqual([]);
  });
});

describe('a donor that is let in', () => {
  it('is told which queens the node has and what it calls them, and a queen is not', async () => {
    const w = await world({ projects: [queen.id, other.id], donors: [donor.id] });
    await w.letIn('project', stranger.id, 'laptop');
    expect(await asks(w.url, donor, 'donor', {})).toEqual([{ key: queen.id }, { key: other.id }, { key: stranger.id, name: 'laptop' }]);
    await expect(new HttpProjectLink({ url: w.url, key: queen }).session.call({ method: 'GET', path: '/v1/queens' })).rejects.toEqual(refusal('forbidden'));
  });

  it('that says it works for a queen is shown to her and to no other, and gets nothing until she takes it', async () => {
    const w = await world({ projects: [queen.id, other.id], donors: [donor.id] });
    const offer = { kinds: ['command' as const], adapters: [], sandboxes: ['docker' as const], images: [], resources: {}, projects: [queen.id], free_slots: 1 };
    await w.donor(donor).claim('c1', offer);
    expect((await w.project(queen).workers()).map((one) => one.donor)).toEqual([donor.id]);
    expect(await w.project(other).workers()).toEqual([]);
  });
});
