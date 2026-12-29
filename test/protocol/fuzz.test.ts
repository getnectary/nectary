// Hostile input, by the thousand. Whatever arrives, `open` must either return a message that was
// really signed, or throw a NectaryError. Any other exception is a bug: it would crash a handler.

import { describe, expect, it } from 'vitest';
import { NectaryError, open, seal, signBytes, utf8, type Envelope } from '../../src/protocol/index.ts';
import { SeededRandom, agentJob, commandJob, doneResult, newKeyPair, sealerFor } from '../../src/testkit/index.ts';

const SEEDS = [1, 2, 3, 4, 5];
const ROUNDS = 400;

function mutateText(text: string, random: SeededRandom): string {
  const alphabet = 'ABCabc019-_=+/ .{}"\u0000é';
  const at = random.int(text.length + 1);
  switch (random.int(4)) {
    case 0:
      return text.slice(0, at) + random.pick([...alphabet]) + text.slice(at + 1);
    case 1:
      return text.slice(0, at) + text.slice(at + 1);
    case 2:
      return text.slice(0, at) + random.pick([...alphabet]) + text.slice(at);
    default:
      return text.slice(0, at);
  }
}

function junk(random: SeededRandom, depth = 0): unknown {
  switch (random.int(depth > 2 ? 6 : 8)) {
    case 0: return null;
    case 1: return random.int(1000) - 500;
    case 2: return random.float() < 0.5;
    case 3: return mutateText('nectary/job.v3', random);
    case 4: return '';
    case 5: return undefined;
    case 6: return Array.from({ length: random.int(4) }, () => junk(random, depth + 1));
    default:
      return Object.fromEntries(
        Array.from({ length: random.int(5) }, () => [random.pick(['type', 'payload', 'key', 'sig', 'kind', 'run', 'x']), junk(random, depth + 1)]),
      );
  }
}

describe.each(SEEDS)('fuzz, seed %i', (seed) => {
  const random = new SeededRandom(seed);
  const queen = newKeyPair(random);
  const worker = newKeyPair(random);
  const sealed = sealerFor(worker);
  const command = commandJob(queen, random);
  const originals: Envelope[] = [
    sealed('job', agentJob(queen, random), queen),
    sealed('job', command, queen),
    seal('cancel', { job_id: 'c'.repeat(32), queen: queen.id, reason: 'no longer needed' }, queen),
    sealed('result', doneResult(worker, { job_id: command.job_id, sha256: 'd'.repeat(64) }), worker),
  ];

  it('a damaged envelope is never accepted and never crashes', () => {
    for (let round = 0; round < ROUNDS; round++) {
      const original = random.pick(originals);
      const field = random.pick(['type', 'payload', 'key', 'sig'] as const);
      const damaged = { ...original, [field]: mutateText(original[field], random) };
      if (damaged[field] === original[field]) continue;
      expect(() => open(damaged), JSON.stringify({ field, value: damaged[field] })).toThrow(NectaryError);
    }
  });

  it('arbitrary values never crash', () => {
    for (let round = 0; round < ROUNDS; round++) {
      const value = junk(random);
      try {
        open(value);
        expect.unreachable(`accepted junk: ${JSON.stringify(value)}`);
      } catch (error) {
        expect(error, JSON.stringify(value)).toBeInstanceOf(NectaryError);
      }
    }
  });

  it('a correctly signed but malformed payload never crashes', () => {
    const valid = JSON.stringify(open(sealed('job', agentJob(queen, random), queen)).payload);
    for (let round = 0; round < ROUNDS; round++) {
      const body = random.float() < 0.5 ? mutateText(valid, random) : JSON.stringify(junk(random) ?? null);
      try {
        const opened = open(signBytes('nectary/job.v3', utf8(body), queen));
        // A mutation can leave the job valid (a changed letter in the sealed part). Then it must
        // still be a job signed by this queen.
        expect(opened.key).toBe(queen.id);
      } catch (error) {
        expect(error, body).toBeInstanceOf(NectaryError);
      }
    }
  });
});
