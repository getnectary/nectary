// The signed wrapper around every message that crosses a trust boundary.
//
// The signature covers the exact payload bytes, so there is no canonical-JSON step to get wrong:
// whoever verifies uses the bytes as received. The payload is parsed only after the signature
// checks out.

import type { z } from 'zod';
import { concatBytes, fromBase64Url, fromUtf8, sha256Hex, toBase64Url, utf8 } from './bytes.ts';
import { NectaryError } from './errors.ts';
import { isKeyId, verify, type KeyId, type KeyPair } from './keys.ts';
import { CLOCK_SKEW_MS, MAX_PAYLOAD_BYTES } from './limits.ts';
import {
  CancelSchema,
  FollowupSecretSchema,
  JobSecretSchema,
  ResultSecretSchema,
  SealedFollowupSchema,
  SealedJobSchema,
  SealedResultSchema,
  type Cancel,
  type FollowupSecret,
  type JobSecret,
  type ResultSecret,
  type SealedFollowup,
  type SealedJob,
  type SealedResult,
} from './messages.ts';
import { openPart, sealPart } from './sealing.ts';

/** `signer` names the payload field that must equal the key that signed the envelope. */
const KINDS = {
  cancel: { type: 'nectary/cancel.v2', schema: CancelSchema, signer: 'queen' },
  sealed_job: { type: 'nectary/job.v3', schema: SealedJobSchema, signer: 'queen' },
  sealed_followup: { type: 'nectary/followup.v3', schema: SealedFollowupSchema, signer: 'queen' },
  sealed_result: { type: 'nectary/result.v3', schema: SealedResultSchema, signer: 'worker' },
} as const;

export type EnvelopeKind = keyof typeof KINDS;
export const ENVELOPE_KINDS = Object.keys(KINDS) as EnvelopeKind[];
export const SUPPORTED_TYPES: string[] = ENVELOPE_KINDS.map((kind) => KINDS[kind].type);

export interface PayloadByKind {
  cancel: Cancel;
  sealed_job: SealedJob;
  sealed_followup: SealedFollowup;
  sealed_result: SealedResult;
}

type DraftByKind = { [K in EnvelopeKind]: z.input<(typeof KINDS)[K]['schema']> };

export interface Envelope {
  type: string;
  /** base64url of the exact bytes that were signed. */
  payload: string;
  key: KeyId;
  /** base64url of the Ed25519 signature. */
  sig: string;
}

export type Opened = {
  [K in EnvelopeKind]: {
    kind: K;
    payload: PayloadByKind[K];
    /** The key that signed it. Already checked against the payload's signer field. */
    key: KeyId;
    /** SHA-256 of the payload bytes: the identity of this exact message. */
    sha256: string;
  };
}[EnvelopeKind];

const SIGNING_DOMAIN = 'nectary-envelope-v1';

/** The type is signed together with the payload, so a signature cannot be moved to another type. */
function signingInput(type: string, payload: Uint8Array): Uint8Array {
  return concatBytes(utf8(`${SIGNING_DOMAIN}\n${type}\n`), payload);
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

/** Signs raw payload bytes. Exposed for tests and tools; application code uses `seal`. */
export function signBytes(type: string, payload: Uint8Array, signer: KeyPair): Envelope {
  return {
    type,
    payload: toBase64Url(payload),
    key: signer.id,
    sig: toBase64Url(signer.sign(signingInput(type, payload))),
  };
}

/**
 * Validates a message, fills in defaults and signs it.
 * Throws `bad_request` if the message is not valid or names a signer other than `signer`.
 */
export function seal<K extends EnvelopeKind>(kind: K, draft: DraftByKind[K], signer: KeyPair): Envelope {
  const spec = KINDS[kind];
  const parsed = spec.schema.safeParse(draft);
  if (!parsed.success) {
    throw new NectaryError('bad_request', `invalid ${kind}: ${describeIssues(parsed.error)}`);
  }
  const named = (parsed.data as Record<string, unknown>)[spec.signer];
  if (named !== signer.id) {
    throw new NectaryError('bad_request', `${kind}.${spec.signer} is not the signing key`);
  }
  const bytes = utf8(JSON.stringify(parsed.data));
  if (bytes.length > MAX_PAYLOAD_BYTES) {
    throw new NectaryError('too_large', `${kind} payload is over the limit`, {
      details: { limit: MAX_PAYLOAD_BYTES },
    });
  }
  return signBytes(spec.type, bytes, signer);
}

function kindOfType(type: string): EnvelopeKind | null {
  return ENVELOPE_KINDS.find((kind) => KINDS[kind].type === type) ?? null;
}

/** True for a type spoken here in a later version: whoever sent it can be told what to do about it. */
function isOlderType(type: string): boolean {
  const [name, version] = type.split('.v');
  if (!/^\d{1,4}$/.test(version ?? '')) return false;
  return SUPPORTED_TYPES.some((ours) => ours.startsWith(`${name}.v`) && Number(version) < Number(ours.split('.v')[1]));
}

/**
 * Checks an envelope received from anyone and returns its message.
 * Throws only NectaryError: `bad_request`, `unsupported_version`, `too_large`, `bad_signature`.
 * Does not check expiry or who is allowed to send what: see `assertNotExpired` and the callers.
 */
export function open(raw: unknown): Opened {
  if (typeof raw !== 'object' || raw === null) {
    throw new NectaryError('bad_request', 'envelope is not an object');
  }
  const { type, payload, key, sig } = raw as Record<string, unknown>;
  if (typeof type !== 'string' || typeof payload !== 'string' || typeof sig !== 'string') {
    throw new NectaryError('bad_request', 'envelope needs string fields: type, payload, key, sig');
  }
  if (!isKeyId(key)) {
    throw new NectaryError('bad_request', 'envelope key is not a key id');
  }
  const kind = kindOfType(type);
  if (kind === null) {
    const older = isOlderType(type) ? ': the Nectary that made it is older than this one and must be updated' : '';
    throw new NectaryError('unsupported_version', `unknown envelope type: ${type.slice(0, 64)}${older}`, {
      details: { supported: SUPPORTED_TYPES },
    });
  }
  // Size is checked on the encoded text first, so a huge payload is never decoded.
  if (payload.length > Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3) + 4) {
    throw new NectaryError('too_large', 'payload is over the limit', {
      details: { limit: MAX_PAYLOAD_BYTES },
    });
  }
  const bytes = fromBase64Url(payload);
  const signature = fromBase64Url(sig);
  if (bytes === null || signature === null) {
    throw new NectaryError('bad_request', 'payload and sig must be base64url');
  }
  if (bytes.length > MAX_PAYLOAD_BYTES) {
    throw new NectaryError('too_large', 'payload is over the limit', {
      details: { limit: MAX_PAYLOAD_BYTES },
    });
  }
  if (!verify(key, signingInput(type, bytes), signature)) {
    throw new NectaryError('bad_signature', 'signature does not verify');
  }

  const spec = KINDS[kind];
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(bytes));
  } catch {
    throw new NectaryError('bad_request', 'payload is not JSON');
  }
  const parsed = spec.schema.safeParse(json);
  if (!parsed.success) {
    throw new NectaryError('bad_request', `invalid ${kind}: ${describeIssues(parsed.error)}`);
  }
  if ((parsed.data as Record<string, unknown>)[spec.signer] !== key) {
    throw new NectaryError('bad_signature', `signed by a key other than ${kind}.${spec.signer}`);
  }
  return { kind, payload: parsed.data, key, sha256: sha256Hex(bytes) } as Opened;
}

/** Like `open`, and also throws `bad_request` if the envelope is of another kind. */
export function openAs<K extends EnvelopeKind>(kind: K, raw: unknown): Extract<Opened, { kind: K }> {
  const opened = open(raw);
  if (opened.kind !== kind) {
    throw new NectaryError('bad_request', `expected a ${kind} envelope, got ${opened.kind}`);
  }
  return opened as Extract<Opened, { kind: K }>;
}

/** Throws `expired` once `nowMs` is past the deadline by more than the allowed clock skew. */
export function assertNotExpired(expiresAtMs: number, nowMs: number): void {
  if (nowMs > expiresAtMs + CLOCK_SKEW_MS) {
    throw new NectaryError('expired', 'envelope is past its expiry', {
      details: { expires_at_ms: expiresAtMs },
    });
  }
}

// ---- the sealed part of a message --------------------------------------------------------------

const SECRETS = {
  job: JobSecretSchema,
  followup: FollowupSecretSchema,
  result: ResultSecretSchema,
} as const;

export type SecretKind = keyof typeof SECRETS;

export interface SecretByKind {
  job: JobSecret;
  followup: FollowupSecret;
  result: ResultSecret;
}

type SecretDraftByKind = { [K in SecretKind]: z.input<(typeof SECRETS)[K]> };

/**
 * Validates the secret part of a message, fills in defaults and seals it under the job key.
 * `label` is from `PART`; `nonce` is 12 new bytes from the `Random` port. Returns what goes in
 * the message's `sealed` field. Throws `bad_request` if the secret is not valid.
 */
export function sealSecret<K extends SecretKind>(
  kind: K,
  draft: SecretDraftByKind[K],
  jobKey: Uint8Array,
  label: string,
  nonce: Uint8Array,
): string {
  const parsed = SECRETS[kind].safeParse(draft);
  if (!parsed.success) {
    throw new NectaryError('bad_request', `invalid sealed part of a ${kind}: ${describeIssues(parsed.error)}`);
  }
  return toBase64Url(sealPart(jobKey, label, utf8(JSON.stringify(parsed.data)), nonce));
}

/**
 * Opens the `sealed` field of a message whose signature was already checked.
 * Throws `bad_signature` if it does not open with this key under this name: it was changed, or
 * sealed for something else. Throws `bad_request` if it opens and is not a valid secret.
 */
export function openSecret<K extends SecretKind>(kind: K, sealed: string, jobKey: Uint8Array, label: string): SecretByKind[K] {
  const bytes = fromBase64Url(sealed);
  const clear = bytes === null ? null : openPart(jobKey, label, bytes);
  if (clear === null) {
    throw new NectaryError('bad_signature', `the sealed part of a ${kind} does not open`);
  }
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(clear));
  } catch {
    throw new NectaryError('bad_request', `the sealed part of a ${kind} is not JSON`);
  }
  const parsed = SECRETS[kind].safeParse(json);
  if (!parsed.success) {
    throw new NectaryError('bad_request', `invalid sealed part of a ${kind}: ${describeIssues(parsed.error)}`);
  }
  return parsed.data as SecretByKind[K];
}
