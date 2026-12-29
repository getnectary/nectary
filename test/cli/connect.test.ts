// A machine that comes with no code: it asks, says what it is called and for a worker whom it works for, and a person
// lets it in. The node carries what each says and decides for neither.

import { afterEach, describe, expect, it } from 'vitest';
import { stateLines } from '../../src/cli/node-page.ts';
import { HttpQueenLink } from '../../src/bridge/index.ts';
import { HttpNodeLink } from '../../src/worker/index.ts';
import { fingerprint, type KeyId } from '../../src/protocol/index.ts';
import { newKeyPair, SeededRandom } from '../../src/testkit/index.ts';
import { closeAll, refusal, world } from './page-world.ts';

const keys = new SeededRandom(9101);
const [queen, other, worker, stranger] = [newKeyPair(keys), newKeyPair(keys), newKeyPair(keys), newKeyPair(keys)];

afterEach(closeAll);

const asks = (url: string, key: typeof queen, role: 'queen' | 'worker', said: { name?: string; for?: string }) =>
  role === 'queen' ? new HttpQueenLink({ url, key, asks: said }).workers() : new HttpNodeLink({ url, key, asks: said }).session.call({ method: 'GET', path: '/v1/queens' });

describe('a key that asks to be let in', () => {
  it('is shown with what it says of itself, let in under that name by a person, and the same again changes nothing', async () => {
    const w = await world({ queens: [queen.id], workers: [] });
    await expect(asks(w.url, stranger, 'queen', { name: 'laptop' })).rejects.toEqual(refusal('forbidden'));
    await expect(asks(w.url, worker, 'worker', { name: 'linux', for: 'laptop' })).rejects.toEqual(refusal('forbidden'));
    const { waiting } = await w.state();
    expect(waiting).toHaveLength(2);
    expect(waiting).toEqual(expect.arrayContaining([expect.objectContaining({ key: worker.id, role: 'worker', called: 'linux', for: 'laptop' }), expect.objectContaining({ key: stranger.id, role: 'queen', called: 'laptop' })]));
    expect(stateLines(await w.state()).join('\n')).toContain(`worker linux, ${fingerprint(worker.id)}, to work for laptop`);

    const letIn = (key: KeyId, role: 'queen' | 'worker', name: string) => w.letIn(role, key, name);
    expect(await letIn(stranger.id, 'queen', 'laptop')).toEqual({ changed: true });
    expect(await letIn(stranger.id, 'queen', 'laptop')).toEqual({ changed: false });
    expect(await letIn(worker.id, 'worker', 'linux')).toEqual({ changed: true });
    expect(w.listed()).toMatchObject({ queens: [queen.id, stranger.id], workers: [worker.id], names: { [stranger.id]: 'laptop', [worker.id]: 'linux' } });
    expect((await w.state()).waiting).toEqual([]);
    expect(await asks(w.url, stranger, 'queen', { name: 'laptop' })).toEqual([]);
  });

  it('gets no name that another key has, and what it says is of a name and nothing else', async () => {
    const w = await world({ queens: [queen.id], workers: [] });
    await w.letIn('queen', stranger.id, 'laptop');
    await w.letIn('queen', other.id, 'laptop');
    expect(w.listed().names).toEqual({ [stranger.id]: 'laptop' });
    for (const said of [{ name: 'a b' }, { name: 'x'.repeat(41) }, { for: 'a\u001b[2J' }]) {
      await expect(asks(w.url, worker, 'worker', said)).rejects.toEqual(refusal('bad_request'));
    }
    expect((await w.state()).waiting).toEqual([]);
  });

  it('is told that the node lets in by invitation only, and is not shown there', async () => {
    const w = await world({ queens: [], workers: [] }, { invitedOnly: true });
    await expect(asks(w.url, stranger, 'queen', { name: 'laptop' })).rejects.toMatchObject({ code: 'forbidden', details: { invited_only: true } });
    expect((await w.state()).waiting).toEqual([]);
  });
});

describe('a worker that is let in', () => {
  it('is told which queens the node has and what it calls them, and a queen is not', async () => {
    const w = await world({ queens: [queen.id, other.id], workers: [worker.id] });
    await w.letIn('queen', stranger.id, 'laptop');
    expect(await asks(w.url, worker, 'worker', {})).toEqual([{ key: queen.id }, { key: other.id }, { key: stranger.id, name: 'laptop' }]);
    await expect(new HttpQueenLink({ url: w.url, key: queen }).session.call({ method: 'GET', path: '/v1/queens' })).rejects.toEqual(refusal('forbidden'));
  });

  it('that says it works for a queen is shown to her and to no other, and gets nothing until she takes it', async () => {
    const w = await world({ queens: [queen.id, other.id], workers: [worker.id] });
    const offer = { kinds: ['command' as const], adapters: [], sandboxes: ['docker' as const], images: [], resources: {}, queens: [queen.id], free_slots: 1 };
    await w.worker(worker).claim('c1', offer);
    expect((await w.queen(queen).workers()).map((one) => one.worker)).toEqual([worker.id]);
    expect(await w.queen(other).workers()).toEqual([]);
  });
});
