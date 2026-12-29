// Sealing: what keeps the node from reading a job. The node carries sealed bytes and never holds
// a key that opens them.
//
// - A job has one job key, made from the queen's seed and the job id. The queen can always
//   make it again; nothing is stored.
// - The job key is wrapped once for each worker that may run the job. A worker's key for receiving
//   secrets is its signing key in another form (Ed25519 to X25519), so a queen can wrap for any
//   worker it knows by id, without asking anyone for a second key.
// - Parts of messages (instructions, a result's text) are sealed with keys made from the job key.
// - Blobs are sealed in pieces, each with its number, so one never has to be whole in memory and
//   a blob that was cut or reordered does not open.
//
// Everything here is node:crypto: X25519, HKDF-SHA256, ChaCha20-Poly1305. Opening never throws on
// bad input: it returns null.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  type KeyObject,
} from 'node:crypto';
import { concatBytes, fromBase64Url, toBase64Url, utf8 } from './bytes.ts';
import { NectaryError } from './errors.ts';
import { isKeyId, keyPairFromSeed, type KeyId } from './keys.ts';

const KEY_LENGTH = 32;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const CIPHER = 'chacha20-poly1305';
const ED25519_PREFIX = 'ed25519:';
// DER wrappers for a raw X25519 private key (PKCS#8) and public key (SPKI).
const X25519_PKCS8_HEADER = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_HEADER = Buffer.from('302a300506032b656e032100', 'hex');
const FIELD_PRIME = 2n ** 255n - 19n;
const ZERO_NONCE = new Uint8Array(NONCE_LENGTH);
const NO_SALT = new Uint8Array(0);

/** A piece of a sealed blob holds this much clear content; only the last may hold less. */
export const BLOB_PIECE_BYTES = 64 * 1024;
/** Bytes a sealed part is longer than its clear content. */
export const PART_OVERHEAD_BYTES = NONCE_LENGTH + TAG_LENGTH;

function hkdf(secret: Uint8Array, salt: Uint8Array, info: string): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', secret, salt, utf8(info), KEY_LENGTH));
}

function encrypt(key: Uint8Array, nonce: Uint8Array, clear: Uint8Array, bound: Uint8Array): Uint8Array {
  const cipher = createCipheriv(CIPHER, key, nonce, { authTagLength: TAG_LENGTH });
  cipher.setAAD(bound, { plaintextLength: clear.length });
  return concatBytes(cipher.update(clear), cipher.final(), cipher.getAuthTag());
}

function decrypt(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, bound: Uint8Array): Uint8Array | null {
  if (key.length !== KEY_LENGTH || sealed.length < TAG_LENGTH) return null;
  try {
    const decipher = createDecipheriv(CIPHER, key, nonce, { authTagLength: TAG_LENGTH });
    decipher.setAAD(bound, { plaintextLength: sealed.length - TAG_LENGTH });
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_LENGTH));
    return concatBytes(decipher.update(sealed.subarray(0, sealed.length - TAG_LENGTH)), decipher.final());
  } catch {
    return null;
  }
}

// ---- a worker's key for receiving secrets -------------------------------------------------------

function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let index = bytes.length - 1; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[index]!);
  return value;
}

function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let square = base % FIELD_PRIME;
  for (let left = exponent; left > 0n; left >>= 1n) {
    if (left & 1n) result = (result * square) % FIELD_PRIME;
    square = (square * square) % FIELD_PRIME;
  }
  return result;
}

/**
 * The X25519 public key that goes with an Ed25519 key id: the same point, written the other way
 * (u = (1 + y) / (1 - y)). Only public bytes are worked on here. Null if the id has no such key.
 */
export function boxPublicOf(id: string): Uint8Array | null {
  if (!isKeyId(id)) return null;
  const raw = fromBase64Url(id.slice(ED25519_PREFIX.length));
  if (raw === null) return null;
  const y = littleEndian(raw) & ((1n << 255n) - 1n);
  if (y >= FIELD_PRIME) return null;
  const below = (FIELD_PRIME + 1n - y) % FIELD_PRIME;
  if (below === 0n) return null;
  let u = ((1n + y) * power(below, FIELD_PRIME - 2n)) % FIELD_PRIME;
  if (u === 0n) return null;
  const out = new Uint8Array(KEY_LENGTH);
  for (let index = 0; index < KEY_LENGTH; index += 1) {
    out[index] = Number(u & 0xffn);
    u >>= 8n;
  }
  return out;
}

function x25519Private(raw: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_HEADER, raw]), format: 'der', type: 'pkcs8' });
}

function x25519Public(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_HEADER, raw]), format: 'der', type: 'spki' });
}

function rawPublic(privateKey: KeyObject): Uint8Array {
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return new Uint8Array(spki.subarray(spki.length - KEY_LENGTH));
}

/** Null when the other side's key is one that gives every caller the same secret. */
function shared(privateKey: KeyObject, publicRaw: Uint8Array): Uint8Array | null {
  try {
    const secret = new Uint8Array(diffieHellman({ privateKey, publicKey: x25519Public(publicRaw) }));
    return secret.some((byte) => byte !== 0) ? secret : null;
  } catch {
    return null;
  }
}

/** What a wrap is tied to: it opens for this job of this queen and for no other. */
export interface WrapFor {
  job_id: string;
  queen: KeyId;
}

/** A job key that only `worker` can open. `epk` and `box` are base64url. */
export interface KeyWrap {
  worker: KeyId;
  epk: string;
  box: string;
}

function wrapInfo(about: WrapFor, worker: KeyId): string {
  return `nectary/wrap/v1\n${about.queen}\n${about.job_id}\n${worker}`;
}

function wrapKey(secret: Uint8Array, epk: Uint8Array, workerPublic: Uint8Array, info: string): Uint8Array {
  return hkdf(secret, concatBytes(epk, workerPublic), info);
}

/**
 * Wraps a job key for one worker. `oneUse` is 32 bytes that are used for this wrap and never
 * again: take them from the `Random` port. Throws `bad_request` if `worker` cannot receive one.
 */
export function wrapJobKey(jobKey: Uint8Array, worker: KeyId, about: WrapFor, oneUse: Uint8Array): KeyWrap {
  if (jobKey.length !== KEY_LENGTH || oneUse.length !== KEY_LENGTH) {
    throw new NectaryError('bad_request', `a job key and the bytes to wrap it with are ${KEY_LENGTH} bytes each`);
  }
  const workerPublic = boxPublicOf(worker);
  const ours = x25519Private(oneUse);
  const secret = workerPublic === null ? null : shared(ours, workerPublic);
  if (workerPublic === null || secret === null) {
    throw new NectaryError('bad_request', 'this worker key cannot be sent a job key');
  }
  const epk = rawPublic(ours);
  const info = wrapInfo(about, worker);
  const box = encrypt(wrapKey(secret, epk, workerPublic, info), ZERO_NONCE, jobKey, utf8(info));
  return { worker, epk: toBase64Url(epk), box: toBase64Url(box) };
}

export interface WorkerBox {
  readonly id: KeyId;
  /** The job key inside a wrap made for this worker and this job, or null. */
  unwrap(wrap: KeyWrap, about: WrapFor): Uint8Array | null;
}

/** The receiving side of a worker's key, from the same seed as its signing key. */
export function workerBoxFromSeed(seed: Uint8Array): WorkerBox {
  const id = keyPairFromSeed(seed).id;
  // The Ed25519 private scalar is the first half of SHA-512(seed); X25519 clamps it the same way.
  const privateKey = x25519Private(createHash('sha512').update(seed).digest().subarray(0, KEY_LENGTH));
  const ourPublic = rawPublic(privateKey);
  return {
    id,
    unwrap(wrap, about) {
      if (wrap.worker !== id) return null;
      const epk = fromBase64Url(wrap.epk);
      const box = fromBase64Url(wrap.box);
      if (epk === null || box === null || epk.length !== KEY_LENGTH) return null;
      const secret = shared(privateKey, epk);
      if (secret === null) return null;
      const info = wrapInfo(about, id);
      const jobKey = decrypt(wrapKey(secret, epk, ourPublic, info), ZERO_NONCE, box, utf8(info));
      return jobKey !== null && jobKey.length === KEY_LENGTH ? jobKey : null;
    },
  };
}

// ---- a queen's keys --------------------------------------------------------------------------

export interface QueenSecrets {
  /** The key of one job. The same job id always gives the same key. */
  jobKey(jobId: string): Uint8Array;
  /**
   * The key of one input blob, from the hash of its clear content: the same file is the same
   * sealed blob within a queen, and another one in any other queen.
   */
  blobKey(clearSha256: string): Uint8Array;
}

export function queenSecretsFromSeed(seed: Uint8Array): QueenSecrets {
  if (seed.length !== KEY_LENGTH) throw new Error(`seed must be ${KEY_LENGTH} bytes`);
  const root = hkdf(seed, NO_SALT, 'nectary/seal/v1');
  return {
    jobKey: (jobId) => hkdf(root, NO_SALT, `nectary/job-key/v1\n${jobId}`),
    blobKey: (clearSha256) => hkdf(root, NO_SALT, `nectary/blob-key/v1\n${clearSha256}`),
  };
}

// ---- parts of messages -------------------------------------------------------------------------

/**
 * Names for what a part is. Each gets a key of its own from the job key, and a part sealed under
 * one name does not open under another: a result's text cannot be passed off as instructions.
 */
export const PART = {
  job: (jobId: string) => `job\n${jobId}`,
  followup: (jobId: string, seq: number) => `followup\n${jobId}\n${seq}`,
  result: (jobId: string, seq: number, worker: KeyId) => `result\n${jobId}\n${seq}\n${worker}`,
  log: (jobId: string, worker: KeyId) => `log\n${jobId}\n${worker}`,
} as const;

function partKey(jobKey: Uint8Array, label: string): Uint8Array {
  return hkdf(jobKey, NO_SALT, `nectary/part/v1\n${label}`);
}

/**
 * Seals bytes under a job key. `nonce` is 12 bytes from the `Random` port, new for every call:
 * the same name may be sealed more than once (a job run again answers the same `seq`).
 */
export function sealPart(jobKey: Uint8Array, label: string, clear: Uint8Array, nonce: Uint8Array): Uint8Array {
  if (jobKey.length !== KEY_LENGTH || nonce.length !== NONCE_LENGTH) {
    throw new NectaryError('bad_request', `a job key is ${KEY_LENGTH} bytes and a nonce ${NONCE_LENGTH}`);
  }
  return concatBytes(nonce, encrypt(partKey(jobKey, label), nonce, clear, utf8(label)));
}

export function openPart(jobKey: Uint8Array, label: string, sealed: Uint8Array): Uint8Array | null {
  if (jobKey.length !== KEY_LENGTH || sealed.length < PART_OVERHEAD_BYTES) return null;
  return decrypt(partKey(jobKey, label), sealed.subarray(0, NONCE_LENGTH), sealed.subarray(NONCE_LENGTH), utf8(label));
}

// ---- blobs -------------------------------------------------------------------------------------

/** How long the sealed form of a blob of `clearSize` bytes is. */
export function sealedBlobSize(clearSize: number): number {
  return clearSize + Math.max(1, Math.ceil(clearSize / BLOB_PIECE_BYTES)) * TAG_LENGTH;
}

/** The piece's number and whether it is the last are part of what is checked on opening. */
function pieceNonce(index: number, last: boolean): Uint8Array {
  const nonce = new Uint8Array(NONCE_LENGTH);
  new DataView(nonce.buffer).setBigUint64(3, BigInt(index));
  nonce[11] = last ? 1 : 0;
  return nonce;
}

const NOTHING = new Uint8Array(0);

/**
 * Seals a blob as it is read. A key seals one content only: for an input, `QueenSecrets.blobKey`
 * of its clear hash; for any other blob, 32 new bytes from the `Random` port.
 */
export class BlobSealer {
  private held: Uint8Array = NOTHING;
  private index = 0;
  private done = false;
  private readonly key: Uint8Array;

  constructor(key: Uint8Array) {
    if (key.length !== KEY_LENGTH) throw new NectaryError('bad_request', `a blob key is ${KEY_LENGTH} bytes`);
    this.key = key;
  }

  /** Give it clear bytes, in any sizes; it returns the sealed bytes that are ready. */
  update(clear: Uint8Array): Uint8Array {
    if (this.done) throw new Error('this blob is already sealed');
    this.held = concatBytes(this.held, clear);
    const out: Uint8Array[] = [];
    // A full piece is sealed only once more content follows it: the last piece is marked as such.
    while (this.held.length > BLOB_PIECE_BYTES) out.push(this.piece(BLOB_PIECE_BYTES, false));
    return concatBytes(...out);
  }

  final(): Uint8Array {
    if (this.done) throw new Error('this blob is already sealed');
    this.done = true;
    return this.piece(this.held.length, true);
  }

  private piece(length: number, last: boolean): Uint8Array {
    const sealed = encrypt(this.key, pieceNonce(this.index, last), this.held.subarray(0, length), NOTHING);
    this.held = this.held.subarray(length);
    this.index += 1;
    return sealed;
  }
}

/** Opens a sealed blob as it is read. After a null, the blob is not to be used. */
export class BlobOpener {
  private held: Uint8Array = NOTHING;
  private index = 0;
  private state: 'open' | 'done' | 'bad' = 'open';
  private readonly key: Uint8Array;
  private static readonly PIECE = BLOB_PIECE_BYTES + TAG_LENGTH;

  constructor(key: Uint8Array) {
    this.key = key;
  }

  /** Give it sealed bytes, in any sizes; it returns the clear bytes that are ready, or null. */
  update(sealed: Uint8Array): Uint8Array | null {
    if (this.state !== 'open') return this.fail();
    this.held = concatBytes(this.held, sealed);
    const out: Uint8Array[] = [];
    while (this.held.length > BlobOpener.PIECE) {
      const clear = this.piece(BlobOpener.PIECE, false);
      if (clear === null) return this.fail();
      out.push(clear);
    }
    return concatBytes(...out);
  }

  /** The last clear bytes, or null if the blob was changed, cut short or put in another order. */
  final(): Uint8Array | null {
    if (this.state !== 'open') return this.fail();
    const clear = this.piece(this.held.length, true);
    if (clear === null) return this.fail();
    this.state = 'done';
    return clear;
  }

  private piece(length: number, last: boolean): Uint8Array | null {
    const clear = decrypt(this.key, pieceNonce(this.index, last), this.held.subarray(0, length), NOTHING);
    this.held = this.held.subarray(length);
    this.index += 1;
    return clear;
  }

  private fail(): null {
    this.state = 'bad';
    this.held = NOTHING;
    return null;
  }
}

/** A whole blob at once, for small ones and for tests. */
export function sealBlob(key: Uint8Array, clear: Uint8Array): Uint8Array {
  const sealer = new BlobSealer(key);
  return concatBytes(sealer.update(clear), sealer.final());
}

export function openBlob(key: Uint8Array, sealed: Uint8Array): Uint8Array | null {
  const opener = new BlobOpener(key);
  const first = opener.update(sealed);
  const last = first === null ? null : opener.final();
  return first === null || last === null ? null : concatBytes(first, last);
}
