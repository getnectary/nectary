// The closed list of transport errors. Every non-2xx reply from the node has this shape, and
// clients decide what to do from `code` alone, never from `message`.
//
// To add a code: add it here, give it a row in ARCHITECTURE.md, and the tests will tell you what
// else must change. Never reuse or rename a code.

import { z } from 'zod';

interface ErrorSpec {
  readonly http: number;
  /** True when sending the same request again, unchanged, can succeed. */
  readonly retryable: boolean;
}

export const ERROR_CODES = {
  bad_request: { http: 400, retryable: false },
  bad_signature: { http: 400, retryable: false },
  unsupported_version: { http: 400, retryable: false },
  expired: { http: 400, retryable: false },
  // Not retryable as-is: get a new session first, then send again.
  unauthenticated: { http: 401, retryable: false },
  forbidden: { http: 403, retryable: false },
  not_found: { http: 404, retryable: false },
  state_conflict: { http: 409, retryable: false },
  lease_expired: { http: 409, retryable: false },
  donor_lost: { http: 409, retryable: false },
  hash_mismatch: { http: 422, retryable: true },
  // Not retryable as-is: upload the blobs in `details.sha256` first, then send again.
  missing_blobs: { http: 422, retryable: false },
  too_large: { http: 413, retryable: false },
  rate_limited: { http: 429, retryable: true },
  quota_exceeded: { http: 429, retryable: false },
  unavailable: { http: 503, retryable: true },
  internal: { http: 500, retryable: true },
} as const satisfies Record<string, ErrorSpec>;

export type ErrorCode = keyof typeof ERROR_CODES;

export const ALL_ERROR_CODES = Object.keys(ERROR_CODES) as ErrorCode[];

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value);
}

export interface ErrorOptions {
  details?: Record<string, unknown>;
  retryAfterS?: number;
}

export class NectaryError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;
  readonly retryAfterS: number | null;

  constructor(code: ErrorCode, message: string, options: ErrorOptions = {}) {
    super(message);
    this.name = 'NectaryError';
    this.code = code;
    this.details = options.details ?? {};
    this.retryAfterS = options.retryAfterS ?? null;
  }

  get http(): number {
    return ERROR_CODES[this.code].http;
  }

  get retryable(): boolean {
    return ERROR_CODES[this.code].retryable;
  }
}

const WireErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string().default(''),
    retryable: z.boolean().optional(),
    retry_after_s: z.number().nonnegative().nullable().optional(),
    details: z.record(z.unknown()).optional(),
  }),
});

export interface WireError {
  error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    retry_after_s: number | null;
    details: Record<string, unknown>;
  };
}

export function errorToWire(error: NectaryError): WireError {
  return {
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      retry_after_s: error.retryAfterS,
      details: error.details,
    },
  };
}

/**
 * Reads an error body. Never throws. A body that is not a valid error, or that names a code this
 * version does not know, becomes `internal`: the peer is broken or newer, and the caller must not
 * guess. `retryable` always comes from our own table, never from the wire.
 */
export function errorFromWire(body: unknown): NectaryError {
  const parsed = WireErrorSchema.safeParse(body);
  if (!parsed.success) {
    return new NectaryError('internal', 'reply is not a valid error body');
  }
  const { code, message, retry_after_s, details } = parsed.data.error;
  if (!isErrorCode(code)) {
    return new NectaryError('internal', `unknown error code from peer: ${code}`, {
      details: { peer_code: code },
    });
  }
  return new NectaryError(code, message, {
    details: details ?? {},
    retryAfterS: retry_after_s ?? undefined,
  });
}

/** Turns anything thrown into a NectaryError, so a handler can always answer with the error shape. */
export function asNectaryError(thrown: unknown): NectaryError {
  if (thrown instanceof NectaryError) return thrown;
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  return new NectaryError('internal', message);
}
