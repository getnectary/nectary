// The password of a node's page: who gets in, and what trying costs whoever tries.

import { describe, expect, it } from 'vitest';
import { Door, DOOR_SESSION_MS, MAX_TRIES, MAX_TRIES_PLACE, TRIES_MS, type KeptPassword } from '../../src/node/index.ts';
import { SeededRandom, T0, VirtualClock } from '../../src/testkit/index.ts';

const HOME = '192.168.1.7';
const PASSWORD = 'a good long one';

function made(before: KeptPassword | null = null, seed = 1) {
  const clock = new VirtualClock(T0);
  const said: string[] = [];
  let kept = before;
  const door = new Door({ clock, random: new SeededRandom(seed), kept: () => kept, keep: (password) => void (kept = password), say: (line) => void said.push(line), cost: { n: 2, r: 1, p: 1 } });
  return { door, clock, said, kept: () => kept };
}

const code = (is: string) => expect.objectContaining({ code: is });

describe('the first visit', () => {
  it('sets the password with the code the node printed, however it was typed, and the same visit sent again is no fault', async () => {
    const { door, kept } = made();
    const given = door.code!;
    expect(given).toMatch(/^[0-9a-hjkmnp-tv-z]{5}-[0-9a-hjkmnp-tv-z]{5}$/);
    const session = await door.first(` ${given.replace('-', '').toUpperCase()} `, PASSWORD, HOME);
    expect(door).toMatchObject({ isSet: true, code: null });
    expect(door.holds(session)).toBe(true);
    const before = kept();
    // The answer was lost, and the browser sent it again.
    expect(door.holds(await door.first(given, PASSWORD, HOME))).toBe(true);
    expect(kept()).toBe(before);
    await expect(door.first(given, 'another long one', HOME)).rejects.toEqual(code('state_conflict'));
    expect(JSON.stringify(kept())).not.toContain(PASSWORD);
  });

  it('two at once with the code: one password stays, and the other is told', async () => {
    const { door } = made();
    const given = door.code!;
    const both = await Promise.allSettled([door.first(given, PASSWORD, HOME), door.first(given, 'another long one', HOME)]);
    expect(both.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    expect(door.holds(await door.enter(PASSWORD, HOME))).toBe(true);
  });

  it('takes no other code, nor a password that is nothing, and nobody goes in meanwhile', async () => {
    const { door } = made();
    const given = door.code!;
    await expect(door.first('00000-00000', PASSWORD, HOME)).rejects.toEqual(code('forbidden'));
    for (const bad of ['', 'short', 'aaaaaaaaaaaaaaa', 'x'.repeat(201)]) await expect(door.first(given, bad, HOME), bad).rejects.toEqual(code('bad_request'));
    await expect(door.enter(PASSWORD, HOME)).rejects.toEqual(code('state_conflict'));
    expect(door.isSet).toBe(false);
  });

  it('of a node that has a password sets none, whatever code it brings', async () => {
    const first = made();
    await first.door.first(first.door.code!, PASSWORD, HOME);
    const again = made(first.kept(), 2);
    expect(again.door.code).toBeNull();
    await expect(again.door.first(first.door.code ?? '00000-00000', 'another long one', HOME)).rejects.toEqual(code('state_conflict'));
    expect(again.door.holds(await again.door.enter(PASSWORD, HOME))).toBe(true);
  });
});

describe('going in', () => {
  const set = async () => {
    const w = made();
    await w.door.first(w.door.code!, PASSWORD, HOME);
    return w;
  };

  it('a session is good for a week, until its browser leaves, and no longer', async () => {
    const { door, clock } = await set();
    const [one, other] = [await door.enter(PASSWORD, HOME), await door.enter(PASSWORD, HOME)];
    door.leave(one);
    door.leave(one);
    expect([door.holds(one), door.holds(other), door.holds('made up'), door.holds(undefined)]).toEqual([false, true, false, false]);
    clock.advance(DOOR_SESSION_MS);
    expect(door.holds(other)).toBe(false);
  });

  it('the same letters from another keyboard are the same password', async () => {
    const { door } = made();
    await door.first(door.code!, 'contrase\u00f1a larga', HOME);
    expect(door.holds(await door.enter('contrasen\u0303a larga', HOME))).toBe(true);
  });

  it('after some wrong ones from a place takes no more from there for a while, the right one neither; from another it does', async () => {
    const { door, clock, said } = await set();
    for (let tried = 0; tried < MAX_TRIES_PLACE; tried += 1) await expect(door.enter(`wrong one ${tried}`, HOME)).rejects.toEqual(code('forbidden'));
    await expect(door.enter(PASSWORD, `::ffff:${HOME}`)).rejects.toEqual(expect.objectContaining({ code: 'rate_limited', retryAfterS: TRIES_MS / 1000 }));
    expect(said.at(-1)).toContain(HOME);
    // Whoever is at the machine of the node is not kept out by those who try from elsewhere.
    expect(door.holds(door.enterWith(door.ticket()))).toBe(true);
    expect(door.holds(await door.enter(PASSWORD, '192.168.1.8'))).toBe(true);
    clock.advance(TRIES_MS);
    expect(door.holds(await door.enter(PASSWORD, HOME))).toBe(true);
  });

  it('many sent at once are as many tries, and only a few of them are worked on', async () => {
    const { door } = await set();
    const all = await Promise.allSettled(Array.from({ length: 50 }, (_, n) => door.enter(`wrong one ${n}`, HOME)));
    const codes = all.map((one) => (one as PromiseRejectedResult).reason.code as string);
    expect(codes.filter((one) => one === 'forbidden').length).toBeLessThanOrEqual(5);
    expect(new Set(codes)).toEqual(new Set(['forbidden', 'rate_limited']));
  });

  it('whoever has a whole network of IPv6 is one place, and all places together have an end too', async () => {
    const { door } = await set();
    for (let tried = 0; tried < MAX_TRIES_PLACE; tried += 1) await expect(door.enter('a wrong one', `2001:db8:0:7::${tried + 1}`)).rejects.toEqual(code('forbidden'));
    await expect(door.enter('a wrong one', '2001:0db8::7:1:2:3:4')).rejects.toEqual(code('rate_limited'));
    for (let tried = MAX_TRIES_PLACE; tried < MAX_TRIES; tried += 1) await expect(door.enter('a wrong one', `10.0.${tried}.1`)).rejects.toEqual(code('forbidden'));
    await expect(door.enter(PASSWORD, '10.1.1.1')).rejects.toEqual(code('rate_limited'));
  });

  it('a ticket lets in once, and for two minutes', async () => {
    const { door, clock } = await set();
    const ticket = door.ticket();
    expect(door.holds(door.enterWith(ticket))).toBe(true);
    expect(() => door.enterWith(ticket)).toThrow(/good once/);
    const late = door.ticket();
    clock.advance(120_000);
    expect(() => door.enterWith(late)).toThrow(/good once/);
  });
});

describe('a password that was forgotten', () => {
  it('taken away, ends every session and is good no more; asked twice, the code is the same one', async () => {
    const { door, kept } = made();
    const session = await door.first(door.code!, PASSWORD, HOME);
    const next = door.reopen();
    expect(door.reopen()).toBe(next);
    expect([door.holds(session), kept()]).toEqual([false, null]);
    await expect(door.enter(PASSWORD, HOME)).rejects.toEqual(code('state_conflict'));
    expect(door.holds(await door.first(next, 'another long one', HOME))).toBe(true);
  });
});
