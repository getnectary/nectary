import { describe, expect, it } from 'vitest';
import { fingerprint, isKeyId, keyPairFromSeed, utf8, verify } from '../../src/protocol/index.ts';

const seed = (byte: number) => new Uint8Array(32).fill(byte);

describe('keys', () => {
  it('gives the same key for the same seed, and another for another seed', () => {
    expect(keyPairFromSeed(seed(1)).id).toBe(keyPairFromSeed(seed(1)).id);
    expect(keyPairFromSeed(seed(1)).id).not.toBe(keyPairFromSeed(seed(2)).id);
  });

  it('matches the RFC 8032 test vector 1', () => {
    const rfcSeed = Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex');
    const rfcPublic = Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex');
    expect(keyPairFromSeed(rfcSeed).id).toBe(`ed25519:${rfcPublic.toString('base64url')}`);
  });

  it('writes ids as ed25519:<43 base64url chars>', () => {
    expect(keyPairFromSeed(seed(1)).id).toMatch(/^ed25519:[A-Za-z0-9_-]{43}$/);
  });

  it('rejects seeds of the wrong length', () => {
    expect(() => keyPairFromSeed(new Uint8Array(31))).toThrow();
  });

  it('verifies its own signature and nothing else', () => {
    const alice = keyPairFromSeed(seed(1));
    const bob = keyPairFromSeed(seed(2));
    const data = utf8('hello');
    const signature = alice.sign(data);

    expect(verify(alice.id, data, signature)).toBe(true);
    expect(verify(bob.id, data, signature)).toBe(false);
    expect(verify(alice.id, utf8('hellp'), signature)).toBe(false);
    const flipped = Uint8Array.from(signature);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(verify(alice.id, data, flipped)).toBe(false);
  });

  it('never throws on malformed input', () => {
    const data = utf8('x');
    const signature = keyPairFromSeed(seed(1)).sign(data);
    for (const id of ['', 'ed25519:', 'ed25519:!!!', 'rsa:abc', `ed25519:${'A'.repeat(42)}`, `ed25519:${'A'.repeat(44)}`]) {
      expect(isKeyId(id)).toBe(false);
      expect(verify(id, data, signature)).toBe(false);
    }
    expect(verify(keyPairFromSeed(seed(1)).id, data, new Uint8Array(10))).toBe(false);
    expect(isKeyId(42)).toBe(false);
  });

  it('gives a short stable fingerprint', () => {
    const id = keyPairFromSeed(seed(1)).id;
    expect(fingerprint(id)).toMatch(/^[0-9a-f]{12}$/);
    expect(fingerprint(id)).toBe(fingerprint(id));
  });
});
