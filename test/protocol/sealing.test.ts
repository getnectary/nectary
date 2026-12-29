import { createPrivateKey, createPublicKey, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BLOB_PIECE_BYTES,
  BlobOpener,
  BlobSealer,
  PART,
  PART_OVERHEAD_BYTES,
  boxPublicOf,
  concatBytes,
  workerBoxFromSeed,
  keyPairFromSeed,
  openBlob,
  openPart,
  queenSecretsFromSeed,
  sealBlob,
  sealPart,
  sealedBlobSize,
  toBase64Url,
  toHex,
  utf8,
  wrapJobKey,
} from '../../src/protocol/index.ts';

const seed = (byte: number) => new Uint8Array(32).fill(byte);
const nonce = (byte: number) => new Uint8Array(12).fill(byte);
const JOB = 'a'.repeat(32);
const queen = keyPairFromSeed(seed(1)).id;
const about = { job_id: JOB, queen };

/** Bytes that are not all alike, so a piece put in another place is seen. */
function content(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = (index * 31 + (index >> 8)) & 0xff;
  return out;
}

function flip(bytes: Uint8Array, at: number): Uint8Array {
  const copy = new Uint8Array(bytes);
  copy[at] = copy[at]! ^ 1;
  return copy;
}

describe('a worker key for receiving secrets', () => {
  it('is the X25519 key of the same seed, worked out from the key id alone', () => {
    const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
    for (const byte of [1, 2, 3, 77, 200, 255]) {
      const scalar = createHash('sha512').update(seed(byte)).digest().subarray(0, 32);
      const privateKey = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, scalar]), format: 'der', type: 'pkcs8' });
      const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
      const expected = toHex(spki.subarray(spki.length - 32));
      expect(toHex(boxPublicOf(keyPairFromSeed(seed(byte)).id)!)).toBe(expected);
    }
  });

  it('matches the known conversion of the RFC 8032 test key 1', () => {
    // crypto_sign_ed25519_pk_to_curve25519 of d75a9801…511a, as libsodium gives it.
    const id = `ed25519:${Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex').toString('base64url')}`;
    expect(toHex(boxPublicOf(id)!)).toBe('d85e07ec22b0ad881537c2f44d662d1a143cf830c57aca4305d85c7a90f6b62e');
  });

  it('has no receiving key for an id that is not a key, nor for the point with y = 1', () => {
    expect(boxPublicOf('ed25519:abc')).toBeNull();
    expect(boxPublicOf('nothing')).toBeNull();
    const one = new Uint8Array(32);
    one[0] = 1;
    expect(boxPublicOf(`ed25519:${toBase64Url(one)}`)).toBeNull();
  });
});

describe('wrapping a job key', () => {
  const jobKey = queenSecretsFromSeed(seed(1)).jobKey(JOB);
  const worker = workerBoxFromSeed(seed(2));
  const other = workerBoxFromSeed(seed(3));
  const wrap = wrapJobKey(jobKey, worker.id, about, seed(9));

  it('opens for the worker it was made for', () => {
    expect(worker.id).toBe(keyPairFromSeed(seed(2)).id);
    expect(toHex(worker.unwrap(wrap, about)!)).toBe(toHex(jobKey));
  });

  it('gives the same wrap for the same inputs, and another with other one-use bytes', () => {
    expect(wrapJobKey(jobKey, worker.id, about, seed(9))).toEqual(wrap);
    expect(wrapJobKey(jobKey, worker.id, about, seed(8)).box).not.toBe(wrap.box);
  });

  it('does not open for another worker, even when the wrap is given its name', () => {
    expect(other.unwrap(wrap, about)).toBeNull();
    expect(other.unwrap({ ...wrap, worker: other.id }, about)).toBeNull();
  });

  it('does not open for another job or another queen', () => {
    expect(worker.unwrap(wrap, { ...about, job_id: 'b'.repeat(32) })).toBeNull();
    expect(worker.unwrap(wrap, { ...about, queen: keyPairFromSeed(seed(4)).id })).toBeNull();
  });

  it('does not open when a byte of it changed, and never throws on rubbish', () => {
    const box = Buffer.from(wrap.box, 'base64url');
    const epk = Buffer.from(wrap.epk, 'base64url');
    for (let at = 0; at < box.length; at += 1) {
      expect(worker.unwrap({ ...wrap, box: toBase64Url(flip(box, at)) }, about)).toBeNull();
    }
    expect(worker.unwrap({ ...wrap, epk: toBase64Url(flip(epk, 0)) }, about)).toBeNull();
    expect(worker.unwrap({ ...wrap, epk: 'not base64 !' }, about)).toBeNull();
    expect(worker.unwrap({ ...wrap, epk: toBase64Url(new Uint8Array(32)) }, about)).toBeNull();
    expect(worker.unwrap({ ...wrap, epk: '', box: '' }, about)).toBeNull();
  });

  it('refuses to wrap for a key that cannot receive, or with bytes of the wrong length', () => {
    const one = new Uint8Array(32);
    one[0] = 1;
    expect(() => wrapJobKey(jobKey, `ed25519:${toBase64Url(one)}`, about, seed(9))).toThrow(/cannot be sent/);
    expect(() => wrapJobKey(jobKey, worker.id, about, new Uint8Array(31))).toThrow();
    expect(() => wrapJobKey(new Uint8Array(16), worker.id, about, seed(9))).toThrow();
  });
});

describe('a queen\'s keys', () => {
  it('gives the same job key for the same job, and another for another job or queen', () => {
    const ours = queenSecretsFromSeed(seed(1));
    expect(toHex(ours.jobKey(JOB))).toBe(toHex(queenSecretsFromSeed(seed(1)).jobKey(JOB)));
    expect(toHex(ours.jobKey(JOB))).not.toBe(toHex(ours.jobKey('b'.repeat(32))));
    expect(toHex(ours.jobKey(JOB))).not.toBe(toHex(queenSecretsFromSeed(seed(2)).jobKey(JOB)));
  });

  it('seals the same file to the same bytes within a queen, and to others in another', () => {
    const file = content(1000);
    const hash = createHash('sha256').update(file).digest('hex');
    const ours = sealBlob(queenSecretsFromSeed(seed(1)).blobKey(hash), file);
    expect(toHex(sealBlob(queenSecretsFromSeed(seed(1)).blobKey(hash), file))).toBe(toHex(ours));
    const theirs = sealBlob(queenSecretsFromSeed(seed(2)).blobKey(hash), file);
    expect(toHex(theirs)).not.toBe(toHex(ours));
    expect(openBlob(queenSecretsFromSeed(seed(1)).blobKey(hash), theirs)).toBeNull();
  });

  it('never uses a blob key as a job key', () => {
    const ours = queenSecretsFromSeed(seed(1));
    expect(toHex(ours.blobKey(JOB))).not.toBe(toHex(ours.jobKey(JOB)));
  });
});

describe('a sealed part', () => {
  const jobKey = queenSecretsFromSeed(seed(1)).jobKey(JOB);
  const worker = keyPairFromSeed(seed(2)).id;
  const text = utf8('do the thing with the file');
  const sealed = sealPart(jobKey, PART.job(JOB), text, nonce(5));

  it('opens to what was sealed, and is longer by a fixed amount', () => {
    expect(openPart(jobKey, PART.job(JOB), sealed)).toEqual(text);
    expect(sealed.length).toBe(text.length + PART_OVERHEAD_BYTES);
  });

  it('does not hold the clear text', () => {
    expect(Buffer.from(sealed).includes(Buffer.from(text.subarray(0, 8)))).toBe(false);
  });

  it('opens under no other name: not as a follow-up, a result, a log, another seq or another job', () => {
    for (const label of [
      PART.followup(JOB, 1),
      PART.result(JOB, 0, worker),
      PART.log(JOB, worker),
      PART.job('b'.repeat(32)),
    ]) {
      expect(openPart(jobKey, label, sealed)).toBeNull();
    }
    const followup = sealPart(jobKey, PART.followup(JOB, 1), text, nonce(5));
    expect(openPart(jobKey, PART.followup(JOB, 2), followup)).toBeNull();
    const result = sealPart(jobKey, PART.result(JOB, 1, worker), text, nonce(5));
    expect(openPart(jobKey, PART.result(JOB, 1, keyPairFromSeed(seed(3)).id), result)).toBeNull();
  });

  it('does not open with another job key', () => {
    expect(openPart(queenSecretsFromSeed(seed(1)).jobKey('b'.repeat(32)), PART.job(JOB), sealed)).toBeNull();
  });

  it('does not open when any byte changed, nor when it is cut', () => {
    for (let at = 0; at < sealed.length; at += 1) {
      expect(openPart(jobKey, PART.job(JOB), flip(sealed, at))).toBeNull();
    }
    expect(openPart(jobKey, PART.job(JOB), sealed.subarray(0, sealed.length - 1))).toBeNull();
    expect(openPart(jobKey, PART.job(JOB), new Uint8Array(0))).toBeNull();
  });

  it('seals the same text to other bytes with another nonce, and both open', () => {
    const again = sealPart(jobKey, PART.job(JOB), text, nonce(6));
    expect(toHex(again)).not.toBe(toHex(sealed));
    expect(openPart(jobKey, PART.job(JOB), again)).toEqual(text);
  });

  it('seals and opens an empty part', () => {
    const empty = sealPart(jobKey, PART.job(JOB), new Uint8Array(0), nonce(1));
    expect(openPart(jobKey, PART.job(JOB), empty)).toEqual(new Uint8Array(0));
  });

  it('refuses a nonce or a key of the wrong length', () => {
    expect(() => sealPart(jobKey, PART.job(JOB), text, new Uint8Array(8))).toThrow();
    expect(() => sealPart(new Uint8Array(8), PART.job(JOB), text, nonce(1))).toThrow();
    expect(openPart(new Uint8Array(8), PART.job(JOB), sealed)).toBeNull();
  });
});

describe('a sealed blob', () => {
  const key = seed(7);
  const P = BLOB_PIECE_BYTES;
  const TAG = 16;

  it('opens to what was sealed, at every size around a piece', () => {
    for (const size of [0, 1, P - 1, P, P + 1, 2 * P, 2 * P + 5, 3 * P]) {
      const clear = content(size);
      const sealed = sealBlob(key, clear);
      expect(sealed.length).toBe(sealedBlobSize(size));
      const opened = openBlob(key, sealed);
      expect(opened === null ? null : toHex(opened) === toHex(clear)).toBe(true);
    }
  });

  it('gives the same bytes however the content is fed in', () => {
    const clear = content(2 * P + 100);
    const whole = sealBlob(key, clear);
    for (const step of [1000, P - 1, P, P + 1, 2 * P + 100]) {
      const sealer = new BlobSealer(key);
      const parts: Uint8Array[] = [];
      for (let at = 0; at < clear.length; at += step) parts.push(sealer.update(clear.subarray(at, at + step)));
      parts.push(sealer.final());
      expect(toHex(concatBytes(...parts))).toBe(toHex(whole));
    }
  });

  it('opens the same however the sealed bytes are fed in, giving content before the end', () => {
    const clear = content(2 * P + 100);
    const sealed = sealBlob(key, clear);
    for (const step of [777, P, P + TAG, P + TAG + 1, sealed.length]) {
      const opener = new BlobOpener(key);
      const parts: Uint8Array[] = [];
      for (let at = 0; at < sealed.length; at += step) parts.push(opener.update(sealed.subarray(at, at + step))!);
      if (step === 777) expect(concatBytes(...parts).length).toBe(2 * P);
      parts.push(opener.final()!);
      expect(toHex(concatBytes(...parts))).toBe(toHex(clear));
    }
  });

  it('never holds more than a piece while sealing or opening', () => {
    const sealer = new BlobSealer(key);
    const opener = new BlobOpener(key);
    const piece = content(P);
    let through = 0;
    for (let round = 0; round < 40; round += 1) {
      const sealed = sealer.update(piece);
      expect(sealed.length).toBeLessThanOrEqual(P + TAG);
      through += opener.update(sealed)!.length;
    }
    through += opener.update(sealer.final())!.length + opener.final()!.length;
    expect(through).toBe(40 * P);
  });

  it('does not open with another key', () => {
    expect(openBlob(seed(8), sealBlob(key, content(100)))).toBeNull();
    expect(openBlob(new Uint8Array(5), sealBlob(key, content(100)))).toBeNull();
  });

  it('does not open when a byte changed in any piece', () => {
    const sealed = sealBlob(key, content(2 * P + 100));
    for (const at of [0, P - 1, P + TAG, 2 * (P + TAG) + 3, sealed.length - 1]) {
      expect(openBlob(key, flip(sealed, at))).toBeNull();
    }
  });

  it('does not open when it is cut at a piece, cut inside one, or has bytes added', () => {
    const sealed = sealBlob(key, content(2 * P + 100));
    expect(openBlob(key, sealed.subarray(0, 2 * (P + TAG)))).toBeNull();
    expect(openBlob(key, sealed.subarray(0, P + TAG))).toBeNull();
    expect(openBlob(key, sealed.subarray(0, sealed.length - 1))).toBeNull();
    expect(openBlob(key, sealed.subarray(0, 0))).toBeNull();
    expect(openBlob(key, concatBytes(sealed, new Uint8Array(1)))).toBeNull();
    expect(openBlob(key, concatBytes(sealed, sealBlob(key, new Uint8Array(0))))).toBeNull();
  });

  it('does not open when two pieces are swapped or one is left out', () => {
    const sealed = sealBlob(key, content(3 * P));
    const piece = (index: number) => sealed.subarray(index * (P + TAG), (index + 1) * (P + TAG));
    expect(openBlob(key, concatBytes(piece(1), piece(0), piece(2)))).toBeNull();
    expect(openBlob(key, concatBytes(piece(0), piece(2)))).toBeNull();
    expect(openBlob(key, concatBytes(piece(0), piece(1), piece(1), piece(2)))).toBeNull();
  });

  it('gives nothing more once it has failed', () => {
    const sealed = sealBlob(key, content(2 * P + 100));
    const opener = new BlobOpener(key);
    expect(opener.update(flip(sealed, 0))).toBeNull();
    expect(opener.update(new Uint8Array(0))).toBeNull();
    expect(opener.final()).toBeNull();
  });

  it('refuses a key of the wrong length, and more content after the end', () => {
    expect(() => new BlobSealer(new Uint8Array(5))).toThrow();
    const sealer = new BlobSealer(key);
    sealer.final();
    expect(() => sealer.update(new Uint8Array(1))).toThrow();
    expect(() => sealer.final()).toThrow();
  });
});
