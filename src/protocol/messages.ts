// The four signed messages. These schemas are the wire contract: what a payload must look like
// after its signature has been checked.
//
// Rules for changing them:
// - Adding an optional field is safe: receivers ignore fields they do not know.
// - Anything else (rename, remove, new required field, new enum value a receiver must act on)
//   needs a new envelope type ("nectary/job.v4"), not an edit here.
// - Nothing here may assume that a job is about code.

import { z } from 'zod';
import { isKeyId } from './keys.ts';
import {
  DEFAULT_OUT_BYTES,
  DEFAULT_STALL_S,
  DEFAULT_WALL_S,
  MAX_ATTEMPTS,
  MAX_INPUTS,
  MAX_KEY_WRAPS,
  MAX_RESULT_FILES,
  MAX_SETUP_CHARS,
  MAX_TEXT_CHARS,
  MAX_WALL_S,
} from './limits.ts';
import { sealedBlobSize } from './sealing.ts';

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
  /** A folder as one blob, in the form `archive.ts` gives. It is unpacked at `path`, never put there as a file. */
  z.object({
    kind: z.literal('archive'),
    sha256,
    size: z.number().int().nonnegative(),
    path: safePath,
  }),
]);
export type Input = z.infer<typeof InputSchema>;

/**
 * What an agent is to work by: its project's rules, the skills the task needs. Each is the path of an input the job
 * itself carries, a file or a folder. Not of a git tree nor of a URL: the worker reads these outside any sandbox to
 * hand them to the agent, and a git tree may hold links to anywhere on its disk. A receiver that does not know the
 * field would run the agent without them: a bridge sends such a job only to a worker that says it takes context.
 */
const contextPaths = z.array(safePath).min(1).max(MAX_INPUTS);

function addContextIssues(ctx: z.RefinementCtx, context: readonly string[] | undefined, inputs: readonly { kind: string; path: string }[]): void {
  (context ?? []).forEach((path, index) => {
    const carried = inputs.some((input) => input.path === path && (input.kind === 'blob' || input.kind === 'archive'));
    if (!carried) ctx.addIssue({ code: 'custom', path: ['run', 'context', index], message: 'not a file or folder the job carries' });
  });
  addDuplicateIssue(ctx, context ?? [], ['run', 'context'], 'duplicate context path');
}

export const RunSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('agent'),
    instructions: text.min(1),
    /** Agent CLIs the queen accepts, in order of preference. */
    adapters: z.array(z.string().regex(/^[a-z0-9-]{1,32}$/)).min(1).max(16),
    model: z.string().max(128).optional(),
    context: contextPaths.optional(),
  }),
  z.object({
    kind: z.literal('command'),
    argv: z.array(z.string().max(4096)).min(1).max(256),
  }),
]);
export type Run = z.infer<typeof RunSchema>;

export const SANDBOX_REQUESTS = ['docker', 'host', 'any'] as const;
export const SANDBOX_MECHANISMS = ['docker', 'host'] as const;

export const ARCHS = ['amd64', 'arm64'] as const;
/** In Docker a job finds `linux`, whatever the machine runs. */
export const SYSTEMS = ['linux', 'macos', 'windows'] as const;

const NeedsSchema = z.object({
  image: pinnedImage.optional(),
  /**
   * What the job needs put in its image before it runs: a shell script. A worker that takes it runs it once over
   * the image, with the rights to install, and keeps what comes out for every job that asks for the same over the
   * same image. In the clear, as the image and the hosts are: the node matches on it, and the worker's owner is
   * shown it whole before the worker takes it. A receiver that does not know it would run the job without: a node
   * hands such a job only to a worker that says it takes setups.
   */
  setup: z.string().min(1).max(MAX_SETUP_CHARS).optional(),
  sandbox: z.enum(SANDBOX_REQUESTS).default('docker'),
  resources: z
    .object({
      cpu: z.number().int().positive().max(1024).optional(),
      memory_mb: z.number().int().positive().optional(),
      gpu: z.boolean().optional(),
      arch: z.enum(ARCHS).optional(),
      os: z.enum(SYSTEMS).optional(),
      /** One entry per card the job needs: of that model, and with at least that memory. */
      gpus: z
        .array(z.object({ model: z.string().min(1).max(128).optional(), memory_mb: z.number().int().positive().optional() }))
        .max(16)
        .optional(),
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
  /**
   * `true`: the job starts containers of its own, and needs a Docker daemon to ask: one of its own, that ends with it.
   * In the clear, as the rest of what it needs: the node matches on it. A receiver that does not know it would run the
   * job with none: a node hands such a job only to a worker that says it gives one to the queen.
   */
  docker: z.boolean().optional(),
});

const WorkerFilterSchema = z.object({
  /** Empty means "any worker the node admits". Trust by default is the bridge filling this in. */
  allow: z.array(keyId).max(1024).default([]),
  deny: z.array(keyId).max(1024).default([]),
});

export const JobSchema = z
  .object({
    job_id: jobId,
    queen: keyId,
    created_at_ms: timeMs,
    expires_at_ms: timeMs,
    run: RunSchema,
    inputs: z.array(InputSchema).max(MAX_INPUTS).default([]),
    needs: NeedsSchema.default({}),
    workers: WorkerFilterSchema.default({}),
    /** How many workers may try, one after another, if a worker is lost or refuses. */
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
    if (job.run.kind === 'agent') addContextIssues(ctx, job.run.context, job.inputs);
    const cacheNames = new Set(job.needs.caches.map((cache) => cache.name));
    if (cacheNames.size !== job.needs.caches.length) {
      ctx.addIssue({ code: 'custom', path: ['needs', 'caches'], message: 'duplicate cache name' });
    }
  });
/** A job in clear: what the queen asks for and the worker opens. It never travels like this: see `SealedJobSchema`. */
export type Job = z.infer<typeof JobSchema>;
/** What a caller writes: fields with defaults may be left out. */
export type JobDraft = z.input<typeof JobSchema>;

// ---- followup and cancel ---------------------------------------------------------------------

/** A follow-up as the worker reads it, once opened. */
export type Followup = Omit<SealedFollowup, 'sealed'> & FollowupSecret;

export const CancelSchema = z.object({
  job_id: jobId,
  queen: keyId,
  reason: z.string().max(1000).default(''),
});
export type Cancel = z.infer<typeof CancelSchema>;

// ---- result ----------------------------------------------------------------------------------

export const RESULT_STATUSES = ['done', 'failed', 'timeout', 'refused'] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];

/**
 * Why a job did not end in `done`. Closed list, grouped by the status it belongs to.
 * `refused`: the worker never started the work. `failed`: it started and could not finish.
 */
export const REASONS_BY_STATUS = {
  done: [],
  refused: [
    'policy_queen',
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
    'worker_error',
  ],
  timeout: ['wall_time'],
} as const satisfies Record<ResultStatus, readonly string[]>;

export const ALL_REASONS = Object.values(REASONS_BY_STATUS).flat();
export type Reason = (typeof ALL_REASONS)[number];

const durationMs = z.number().int().nonnegative();

// ---- sealed messages -------------------------------------------------------------------------
//
// A job, a follow-up and a result, with what the node has no need to read out of its sight. Each has
// a clear part, signed, and a `sealed` part that only the queen and the workers named
// in `keys` can open (see sealing.ts). What stays clear is what the node works with: who, when,
// what kind, what the job needs, how big, how it ended. A cancel says nothing worth sealing.

const base64Url = /^[A-Za-z0-9_-]+$/;
/** base64url of 32 bytes. */
const rawKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'must be 32 bytes in base64url');
/** base64url of a part sealed with `sealPart`. Its real limit is the size of the payload. */
const sealedPart = z.string().min(1).max(400_000).regex(base64Url, 'must be base64url');
/** A blob as the node stores it: sealed. */
const storedBlob = z.object({ sha256, size: z.number().int().nonnegative() });

export const KeyWrapSchema = z.object({
  worker: keyId,
  epk: rawKey,
  box: z.string().regex(/^[A-Za-z0-9_-]{64}$/, 'must be 48 bytes in base64url'),
});

function addDuplicateIssue(ctx: z.RefinementCtx, values: readonly string[], path: (string | number)[], message: string): void {
  if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', path, message });
}

/** The clear part of a job. `run` keeps only what a node needs to find a worker for it. */
export const SealedJobSchema = z
  .object({
    job_id: jobId,
    queen: keyId,
    created_at_ms: timeMs,
    expires_at_ms: timeMs,
    run: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('agent'), adapters: z.array(z.string().regex(/^[a-z0-9-]{1,32}$/)).min(1).max(16) }),
      z.object({ kind: z.literal('command') }),
    ]),
    /** The sealed blobs the job's inputs are in. Which file each is, only the sealed part says. */
    blobs: z.array(storedBlob).max(MAX_INPUTS).default([]),
    needs: NeedsSchema.default({}),
    workers: WorkerFilterSchema.default({}),
    attempts: z.number().int().min(1).max(MAX_ATTEMPTS).default(1),
    /** The job key, wrapped for each worker that may run the job. A worker with none cannot run it. */
    keys: z.array(KeyWrapSchema).min(1).max(MAX_KEY_WRAPS),
    /** Opens to a `JobSecret`, under `PART.job(job_id)`. */
    sealed: sealedPart,
  })
  .superRefine((job, ctx) => {
    if (job.expires_at_ms <= job.created_at_ms) {
      ctx.addIssue({ code: 'custom', path: ['expires_at_ms'], message: 'must be after created_at_ms' });
    }
    addDuplicateIssue(ctx, job.keys.map((wrap) => wrap.worker), ['keys'], 'two wraps for the same worker');
    addDuplicateIssue(ctx, job.blobs.map((blob) => blob.sha256), ['blobs'], 'duplicate blob');
    addDuplicateIssue(ctx, job.needs.caches.map((cache) => cache.name), ['needs', 'caches'], 'duplicate cache name');
    job.keys.forEach((wrap, index) => {
      const allowed = job.workers.allow.length === 0 || job.workers.allow.includes(wrap.worker);
      if (!allowed || job.workers.deny.includes(wrap.worker)) {
        ctx.addIssue({ code: 'custom', path: ['keys', index, 'worker'], message: 'a wrap for a worker the job does not go to' });
      }
    });
  });
export type SealedJob = z.infer<typeof SealedJobSchema>;
export type SealedJobDraft = z.input<typeof SealedJobSchema>;

/** A blob input, and an archive the same way: `sha256` and `size` are of the clear file, `stored` is the sealed blob it is in. */
const SealedBlobInputSchema = z.object({
  kind: z.literal('blob'),
  sha256,
  size: z.number().int().nonnegative(),
  path: safePath,
  stored: sha256,
  key: rawKey,
});

export const JobSecretSchema = z
  .object({
    run: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('agent'), instructions: text.min(1), model: z.string().max(128).optional(), context: contextPaths.optional() }),
      z.object({ kind: z.literal('command'), argv: z.array(z.string().max(4096)).min(1).max(256) }),
    ]),
    inputs: z
      .array(
        z.discriminatedUnion('kind', [
          z.object({
            kind: z.literal('git'),
            url: httpsUrl,
            commit: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, 'commit must be a full hash'),
            path: safePath,
          }),
          z.object({ kind: z.literal('url'), url: httpsUrl, sha256, path: safePath }),
          SealedBlobInputSchema,
          SealedBlobInputSchema.extend({ kind: z.literal('archive') }),
        ]),
      )
      .max(MAX_INPUTS)
      .default([]),
  })
  .superRefine((secret, ctx) => {
    secret.inputs.forEach((input, index) => {
      if (input.path === 'out' || input.path.startsWith('out/')) {
        ctx.addIssue({ code: 'custom', path: ['inputs', index, 'path'], message: '"out" is reserved for results' });
      }
    });
    addDuplicateIssue(ctx, secret.inputs.map((input) => input.path), ['inputs'], 'duplicate input path');
    if (secret.run.kind === 'agent') addContextIssues(ctx, secret.run.context, secret.inputs);
  });
export type JobSecret = z.infer<typeof JobSecretSchema>;
export type JobSecretDraft = z.input<typeof JobSecretSchema>;

/** What the clear part names and what the sealed part uses must be the same blobs, of the size a sealed blob has. */
function blobsProblem(
  clear: readonly { sha256: string; size: number }[],
  used: readonly { stored: string; size: number }[],
): string | null {
  const bySha = new Map(clear.map((blob) => [blob.sha256, blob.size]));
  for (const blob of used) {
    const size = bySha.get(blob.stored);
    if (size === undefined) return 'the sealed part uses a blob the clear part does not name';
    if (size !== sealedBlobSize(blob.size)) return 'a blob is not the size its clear content would seal to';
  }
  const stored = new Set(used.map((blob) => blob.stored));
  return clear.every((blob) => stored.has(blob.sha256)) ? null : 'the clear part names a blob the sealed part does not use';
}

/**
 * Why a job's sealed part does not belong to its clear part, or null. Both are the queen's
 * word, so a mismatch is a fault of whoever made the job, found by the worker before it runs.
 */
export function jobSecretProblem(job: SealedJob, secret: JobSecret): string | null {
  if (job.run.kind !== secret.run.kind) return 'the sealed part is of another kind of job';
  return blobsProblem(job.blobs, secret.inputs.flatMap((input) => (input.kind === 'blob' || input.kind === 'archive' ? [input] : [])));
}

export const SealedFollowupSchema = z.object({
  job_id: jobId,
  queen: keyId,
  seq: z.number().int().min(1).max(10_000),
  prev_result: sha256,
  /** Opens to a `FollowupSecret`, under `PART.followup(job_id, seq)`. */
  sealed: sealedPart,
  expires_at_ms: timeMs,
});
export type SealedFollowup = z.infer<typeof SealedFollowupSchema>;

export const FollowupSecretSchema = z.object({ instructions: text.min(1) });
export type FollowupSecret = z.infer<typeof FollowupSecretSchema>;

/** As `REASONS_BY_STATUS`, and one more: the worker was handed a job it has no key for. */
export const SEALED_REASONS_BY_STATUS = {
  ...REASONS_BY_STATUS,
  refused: [...REASONS_BY_STATUS.refused, 'sealed_unreadable'],
} as const satisfies Record<ResultStatus, readonly string[]>;
export const ALL_SEALED_REASONS = Object.values(SEALED_REASONS_BY_STATUS).flat();
export type SealedReason = (typeof ALL_SEALED_REASONS)[number];

export const SealedResultSchema = z
  .object({
    job_id: jobId,
    job_sha256: sha256,
    seq: z.number().int().min(0).max(10_000),
    /** SHA-256 of the follow-up payload this answers: every message of a job names the one before. */
    followup_sha256: sha256.optional(),
    worker: keyId,
    status: z.enum(RESULT_STATUSES),
    reason: z.enum(ALL_SEALED_REASONS as [SealedReason, ...SealedReason[]]).optional(),
    exit_code: z.number().int().optional(),
    /** The sealed blobs the files of `out/` are in. */
    blobs: z.array(storedBlob).max(MAX_RESULT_FILES).default([]),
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
    /**
     * Opens to a `ResultSecret`, under `PART.result(job_id, seq, worker)`. Left out when there is
     * nothing to say, and by a worker that could not open the job: it has no key to seal with.
     */
    sealed: sealedPart.optional(),
  })
  .superRefine((result, ctx) => {
    const allowed: readonly string[] = SEALED_REASONS_BY_STATUS[result.status];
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
    if ((result.seq === 0) !== (result.followup_sha256 === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['followup_sha256'],
        message: 'the answer to a follow-up names it, and the first result names none',
      });
    }
    addDuplicateIssue(ctx, result.blobs.map((blob) => blob.sha256), ['blobs'], 'duplicate blob');
    if (result.sealed === undefined && result.blobs.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['blobs'], message: 'blobs with no sealed part to say what they are' });
    }
    if (result.reason === 'sealed_unreadable' && result.sealed !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['sealed'], message: 'a worker that could not open the job seals nothing' });
    }
  });
export type SealedResult = z.infer<typeof SealedResultSchema>;
export type SealedResultDraft = z.input<typeof SealedResultSchema>;

export const ResultSecretSchema = z
  .object({
    /** agent: its final message. command: the tail of its output. */
    message: text.default(''),
    /** Files under `out/`: name, size and hash of the clear file, and the sealed blob it is in. */
    files: z
      .array(z.object({ name: safePath, size: z.number().int().nonnegative(), sha256, stored: sha256, key: rawKey }))
      .max(MAX_RESULT_FILES)
      .default([]),
    refs: z.array(z.object({ kind: z.string().max(64) }).passthrough()).max(64).default([]),
    /** The worker's word. Recorded, never trusted. */
    claimed: z
      .object({
        adapter: z.string().max(64).optional(),
        cli_version: z.string().max(64).optional(),
        model: z.string().max(128).optional(),
        usage: z.record(z.number().nonnegative()).optional(),
      })
      .default({}),
  })
  .superRefine((secret, ctx) => {
    addDuplicateIssue(ctx, secret.files.map((file) => file.name), ['files'], 'duplicate file name');
  });
export type ResultSecret = z.infer<typeof ResultSecretSchema>;
export type ResultSecretDraft = z.input<typeof ResultSecretSchema>;

type ClearFile = { name: string; size: number; sha256: string };
/** A result in clear, as the queen reads it once opened. */
export type Result = Omit<SealedResult, 'blobs' | 'sealed' | 'followup_sha256'> & Omit<ResultSecret, 'files'> & { files: ClearFile[] };
/** What a worker writes of a result before it is sealed: fields with defaults may be left out. */
export type ResultDraft = Omit<SealedResultDraft, 'blobs' | 'sealed' | 'followup_sha256'> & Omit<ResultSecretDraft, 'files'> & { files?: ClearFile[] };

/** Why a result's sealed part does not belong to its clear part, or null. */
export function resultSecretProblem(result: SealedResult, secret: ResultSecret): string | null {
  return blobsProblem(result.blobs, secret.files);
}
