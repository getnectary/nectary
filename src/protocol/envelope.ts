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
  FollowupSchema,
  JobSchema,
  ResultSchema,
  type Cancel,
  type Followup,
  type Job,
  type Result,
} from './messages.ts';

/** `signer` names the payload field that must equal the key that signed the envelope. */
const KINDS = {
  job: { type: 'nectary/job.v1', schema: JobSchema, signer: 'project' },
  followup: { type: 'nectary/followup.v1', schema: FollowupSchema, signer: 'project' },
  cancel: { type: 'nectary/cancel.v1', schema: CancelSchema, signer: 'project' },
  result: { type: 'nectary/result.v1', schema: ResultSchema, signer: 'donor' },
} as const;

export type EnvelopeKind = keyof typeof KINDS;
export const ENVELOPE_KINDS = Object.keys(KINDS) as EnvelopeKind[];
export const SUPPORTED_TYPES: string[] = ENVELOPE_KINDS.map((kind) => KINDS[kind].type);

export interface PayloadByKind {
  job: Job;
  followup: Followup;
  cancel: Cancel;
  result: Result;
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
    throw new NectaryError('unsupported_version', `unknown envelope type: ${type.slice(0, 64)}`, {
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
