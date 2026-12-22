// Identity. A project and a donor are each an Ed25519 key. The public key, written as
// "ed25519:<base64url of 32 bytes>", is the id used everywhere in the protocol.

import { createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from 'node:crypto';
import { fromBase64Url, sha256Hex, toBase64Url, utf8 } from './bytes.ts';

const KEY_PREFIX = 'ed25519:';
const SEED_LENGTH = 32;
const PUBLIC_LENGTH = 32;
const SIGNATURE_LENGTH = 64;
// DER wrappers for a raw Ed25519 seed (PKCS#8) and a raw public key (SPKI).
const PKCS8_HEADER = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_HEADER = Buffer.from('302a300506032b6570032100', 'hex');

export type KeyId = string;

export interface KeyPair {
  readonly id: KeyId;
  sign(data: Uint8Array): Uint8Array;
}

/** The same seed always gives the same key. The seed is the secret to store. */
export function keyPairFromSeed(seed: Uint8Array): KeyPair {
  if (seed.length !== SEED_LENGTH) throw new Error(`seed must be ${SEED_LENGTH} bytes`);
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_HEADER, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const id = KEY_PREFIX + toBase64Url(spki.subarray(spki.length - PUBLIC_LENGTH));
  return {
    id,
    sign: (data) => new Uint8Array(nodeSign(null, data, privateKey)),
  };
}

function publicBytes(id: string): Uint8Array | null {
  if (!id.startsWith(KEY_PREFIX)) return null;
  const bytes = fromBase64Url(id.slice(KEY_PREFIX.length));
  return bytes !== null && bytes.length === PUBLIC_LENGTH ? bytes : null;
}

export function isKeyId(value: unknown): value is KeyId {
  return typeof value === 'string' && publicBytes(value) !== null;
}

/** Never throws: anything malformed is simply not a valid signature. */
export function verify(id: string, data: Uint8Array, signature: Uint8Array): boolean {
  const raw = publicBytes(id);
  if (raw === null || signature.length !== SIGNATURE_LENGTH) return false;
  try {
    const publicKey = createPublicKey({
      key: Buffer.concat([SPKI_HEADER, raw]),
      format: 'der',
      type: 'spki',
    });
    return nodeVerify(null, data, publicKey, signature);
  } catch {
    return false;
  }
}

/** Short form for logs and status pages. Not an identifier: never compare with it. */
export function fingerprint(id: KeyId): string {
  return sha256Hex(utf8(id)).slice(0, 12);
}
