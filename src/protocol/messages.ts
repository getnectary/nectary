// The four signed messages. These schemas are the wire contract: what a payload must look like
// after its signature has been checked.
//
// Rules for changing them:
// - Adding an optional field is safe: receivers ignore fields they do not know.
// - Anything else (rename, remove, new required field, new enum value a receiver must act on)
//   needs a new envelope type ("nectary/job.v2"), not an edit here.
// - Nothing here may assume that a job is about code.

import { z } from 'zod';
import { isKeyId } from './keys.ts';
import {
  DEFAULT_OUT_BYTES,
  DEFAULT_STALL_S,
  DEFAULT_WALL_S,
  MAX_ATTEMPTS,
  MAX_INPUTS,
  MAX_RESULT_FILES,
  MAX_TEXT_CHARS,
  MAX_WALL_S,
} from './limits.ts';

// ---- building blocks -------------------------------------------------------------------------

const keyId = z.string().refine(isKeyId, 'not a key id');
const jobId = z.string().regex(/^[0-9a-f]{32}$/, 'job id is 32 lowercase hex chars');
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'sha256 is 64 lowercase hex chars');
const timeMs = z.number().int().nonnegative();
const text = z.string().max(MAX_TEXT_CHARS);
const httpsUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'must be an https URL');
const hostname = z
  .string()
  .max(253)
  .regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/);

/**
 * A path that stays inside the directory it is joined to: relative, forward slashes, no empty,
 * "." or ".." segments, no control characters. Everything a peer names on our disk goes through
 * this.
 */
export function isSafeRelativePath(value: string): boolean {
  if (value.length === 0 || value.length > 1024) return false;
  if (value.startsWith('/') || value.includes('\\')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

const safePath = z.string().refine(isSafeRelativePath, 'not a safe relative path');

/** A Docker image pinned by digest, so the same job always runs the same bytes. */
const pinnedImage = z
  .string()
  .max(512)
  .regex(/^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/, 'image must be pinned as name@sha256:<digest>');

// ---- job -------------------------------------------------------------------------------------

export const InputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('git'),
    url: httpsUrl,
    commit: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, 'commit must be a full hash'),
    path: safePath,
  }),
  z.object({ kind: z.literal('url'), url: httpsUrl, sha256, path: safePath }),
  z.object({
    kind: z.literal('blob'),
    sha256,
    size: z.number().int().nonnegative(),
    path: safePath,
  }),
]);
export type Input = z.infer<typeof InputSchema>;

export const RunSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('agent'),
    instructions: text.min(1),
    /** Agent CLIs the project accepts, in order of preference. */
    adapters: z.array(z.string().regex(/^[a-z0-9-]{1,32}$/)).min(1).max(16),
    model: z.string().max(128).optional(),
  }),
  z.object({
    kind: z.literal('command'),
    argv: z.array(z.string().max(4096)).min(1).max(256),
  }),
]);
export type Run = z.infer<typeof RunSchema>;

export const SANDBOX_REQUESTS = ['docker', 'host', 'any'] as const;
export const SANDBOX_MECHANISMS = ['docker', 'host'] as const;

const NeedsSchema = z.object({
  image: pinnedImage.optional(),
  sandbox: z.enum(SANDBOX_REQUESTS).default('docker'),
  resources: z
    .object({
      cpu: z.number().int().positive().max(1024).optional(),
      memory_mb: z.number().int().positive().optional(),
      gpu: z.boolean().optional(),
    })
    .default({}),
  egress: z.array(hostname).max(64).default([]),
  max_wall_s: z.number().int().positive().max(MAX_WALL_S).default(DEFAULT_WALL_S),
  max_out_bytes: z.number().int().positive().default(DEFAULT_OUT_BYTES),
  stall_s: z.number().int().positive().max(MAX_WALL_S).default(DEFAULT_STALL_S),
  caches: z
    .array(
      z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
        path: z
          .string()
          .max(1024)
          .refine(
            (value) => value.startsWith('/') && isSafeRelativePath(value.slice(1)),
            'cache path must be absolute and normalised',
          ),
      }),
    )
    .max(16)
    .default([]),
});

const DonorFilterSchema = z.object({
  /** Empty means "any donor the node admits". Trust by default is the bridge filling this in. */
  allow: z.array(keyId).max(1024).default([]),
  deny: z.array(keyId).max(1024).default([]),
});

export const JobSchema = z
  .object({
    job_id: jobId,
    project: keyId,
    created_at_ms: timeMs,
    expires_at_ms: timeMs,
    run: RunSchema,
    inputs: z.array(InputSchema).max(MAX_INPUTS).default([]),
    needs: NeedsSchema.default({}),
    donors: DonorFilterSchema.default({}),
    /** How many donors may try, one after another, if a donor is lost or refuses. */
    attempts: z.number().int().min(1).max(MAX_ATTEMPTS).default(1),
  })
  .superRefine((job, ctx) => {
    if (job.expires_at_ms <= job.created_at_ms) {
      ctx.addIssue({ code: 'custom', path: ['expires_at_ms'], message: 'must be after created_at_ms' });
    }
    const seen = new Set<string>();
    job.inputs.forEach((input, index) => {
      if (input.path === 'out' || input.path.startsWith('out/')) {
        ctx.addIssue({ code: 'custom', path: ['inputs', index, 'path'], message: '"out" is reserved for results' });
      }
      if (seen.has(input.path)) {
        ctx.addIssue({ code: 'custom', path: ['inputs', index, 'path'], message: 'duplicate input path' });
      }
      seen.add(input.path);
    });
    const cacheNames = new Set(job.needs.caches.map((cache) => cache.name));
    if (cacheNames.size !== job.needs.caches.length) {
      ctx.addIssue({ code: 'custom', path: ['needs', 'caches'], message: 'duplicate cache name' });
    }
  });
export type Job = z.infer<typeof JobSchema>;
/** What a caller writes: fields with defaults may be left out. */
export type JobDraft = z.input<typeof JobSchema>;

// ---- followup and cancel ---------------------------------------------------------------------

export const FollowupSchema = z.object({
  job_id: jobId,
  project: keyId,
  /** 1 for the first follow-up. The result that answers it carries the same seq. */
  seq: z.number().int().min(1).max(10_000),
  /** SHA-256 of the result payload this follow-up continues from. */
  prev_result: sha256,
  instructions: text.min(1),
  expires_at_ms: timeMs,
});
export type Followup = z.infer<typeof FollowupSchema>;

export const CancelSchema = z.object({
  job_id: jobId,
  project: keyId,
  reason: z.string().max(1000).default(''),
});
export type Cancel = z.infer<typeof CancelSchema>;

// ---- result ----------------------------------------------------------------------------------

export const RESULT_STATUSES = ['done', 'failed', 'timeout', 'refused'] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];

/**
 * Why a job did not end in `done`. Closed list, grouped by the status it belongs to.
 * `refused`: the donor never started the work. `failed`: it started and could not finish.
 */
export const REASONS_BY_STATUS = {
  done: [],
  refused: [
    'policy_project',
    'policy_kind',
    'policy_adapter',
    'policy_image',
    'policy_sandbox',
    'policy_egress',
    'policy_resources',
    'policy_limits',
  ],
  failed: [
    'input_fetch_failed',
    'input_hash_mismatch',
    'agent_crashed',
    'agent_no_output',
    'command_exit_nonzero',
    'out_too_large',
    'secret_in_output',
    'cli_not_logged_in',
    'provider_rate_limited',
    'cancelled',
    'donor_error',
  ],
  timeout: ['wall_time'],
} as const satisfies Record<ResultStatus, readonly string[]>;

export const ALL_REASONS = Object.values(REASONS_BY_STATUS).flat();
export type Reason = (typeof ALL_REASONS)[number];

const durationMs = z.number().int().nonnegative();

export const ResultSchema = z
  .object({
    job_id: jobId,
    /** SHA-256 of the job payload this answers. Binds the result to the exact job. */
    job_sha256: sha256,
    /** 0 for the first run, then the seq of the follow-up it answers. */
    seq: z.number().int().min(0).max(10_000),
    donor: keyId,
    status: z.enum(RESULT_STATUSES),
    reason: z.enum(ALL_REASONS as [Reason, ...Reason[]]).optional(),
    /** agent: its final message. command: the tail of its output. */
    message: text.default(''),
    exit_code: z.number().int().optional(),
    /** Files under `out/`, named relative to it. Content travels as blobs. */
    files: z
      .array(z.object({ name: safePath, size: z.number().int().nonnegative(), sha256 }))
      .max(MAX_RESULT_FILES)
      .default([]),
    refs: z.array(z.object({ kind: z.string().max(64) }).passthrough()).max(64).default([]),
    /** The donor's word. Recorded, never trusted. */
    claimed: z
      .object({
        adapter: z.string().max(64).optional(),
        cli_version: z.string().max(64).optional(),
        model: z.string().max(128).optional(),
        usage: z.record(z.number().nonnegative()).optional(),
      })
      .default({}),
    sandbox: z.enum(SANDBOX_MECHANISMS).optional(),
    platform: z.object({ os: z.string().max(32), arch: z.string().max(32) }).optional(),
    timings: z
      .object({
        fetch_ms: durationMs.optional(),
        start_ms: durationMs.optional(),
        run_ms: durationMs.optional(),
        collect_ms: durationMs.optional(),
      })
      .default({}),
    started_at_ms: timeMs,
    finished_at_ms: timeMs,
  })
  .superRefine((result, ctx) => {
    const allowed: readonly string[] = REASONS_BY_STATUS[result.status];
    if (result.status === 'done') {
      if (result.reason !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['reason'], message: 'a done result has no reason' });
      }
    } else if (result.reason === undefined || !allowed.includes(result.reason)) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: `status ${result.status} needs one of: ${allowed.join(', ')}`,
      });
    }
    if (result.finished_at_ms < result.started_at_ms) {
      ctx.addIssue({ code: 'custom', path: ['finished_at_ms'], message: 'before started_at_ms' });
    }
    const names = new Set(result.files.map((file) => file.name));
    if (names.size !== result.files.length) {
      ctx.addIssue({ code: 'custom', path: ['files'], message: 'duplicate file name' });
    }
  });
export type Result = z.infer<typeof ResultSchema>;
export type ResultDraft = z.input<typeof ResultSchema>;
