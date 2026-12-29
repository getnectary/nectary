// What a worker sends that carries no signature: the offer of a claim and the heartbeat. Anyone
// with a worker session can put anything here, so every field is checked and bounded before the
// node acts on it.

import { z } from 'zod';
import { isKeyId, NectaryError, SANDBOX_MECHANISMS, type KeyId, ARCHS, SYSTEMS } from '../protocol/index.ts';

const MAX_TAIL_CHARS = 8_000;
const MAX_LIST = 1024;
/** Most characters a worker may say of its default image. */
export const MAX_IMAGE_NOTES = 256;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const hostname = z
  .string()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/);

export const ClaimIdSchema = z.string().min(1).max(128);

/** What a worker can run right now. The node matches jobs against it; the worker's policy still decides. */
/** A card the worker lends. */
export const GpuSchema = z.object({ model: z.string().min(1).max(128), memory_mb: z.number().int().positive() });
const adapterName = z.string().regex(/^[a-z0-9-]{1,32}$/);
/** Most models a worker may name of one agent CLI. */
export const MAX_MODELS = 64;
const modelName = z.string().min(1).max(128);

export const OfferSchema = z.object({
  kinds: z.array(z.enum(['agent', 'command'])).max(8),
  adapters: z.array(z.string().regex(/^[a-z0-9-]{1,32}$/)).max(64),
  sandboxes: z.array(z.enum(SANDBOX_MECHANISMS)).max(8),
  /** Pinned images the worker has or will pull. */
  images: z.array(z.string().max(512)).max(MAX_LIST),
  resources: z.object({
    cpu: z.number().int().positive().optional(),
    memory_mb: z.number().int().positive().optional(),
    gpu: z.boolean().optional(),
    /** Of the worker's machine, when its owner says. */
    arch: z.enum(ARCHS).optional(),
    os: z.enum(SYSTEMS).optional(),
    gpus: z.array(GpuSchema).max(16).optional(),
  }),
  /** Queens the worker accepted. A worker works for no one it has not accepted. */
  queens: z.array(z.custom<KeyId>(isKeyId, 'not a key id')).max(MAX_LIST),
  free_slots: z.number().int().min(0).max(MAX_LIST),
  /**
   * Jobs whose work the worker still has although its lease ran out. It gets such a job back
   * before any other and without a free slot: the work is already on that machine.
   */
  holding: z.array(z.string().regex(/^[0-9a-f]{32}$/)).max(64).default([]),
  /**
   * Agent CLIs the worker has but leaves out of `adapters` for now: rate limited until `until_ms`,
   * or not logged in (null: until a person fixes it). So that a queen can be told why, and a job the
   * worker gave back for it does not go to it again meanwhile.
   */
  paused: z
    .array(
      z.object({
        adapter: z.string().regex(/^[a-z0-9-]{1,32}$/),
        why: z.enum(['rate_limited', 'not_logged_in']),
        until_ms: z.number().int().nonnegative().nullable(),
        /** Only these models of it are out: with others left, the CLI stays in `adapters`. */
        models: z.array(modelName).max(MAX_MODELS).optional(),
      }),
    )
    .max(64)
    .optional(),
  /** What agents may run without asking, per queen: each queen is told of its own only. */
  agent_tools: z.record(z.string().refine(isKeyId, 'not a key id'), z.array(z.string().max(256)).max(64)).optional(),
  /**
   * The models of each agent CLI, as the worker declares them: nobody can check them. The first is the one a
   * job that names none gets. A name alone is a list of one: all that a worker of before sends.
   */
  models: z.record(adapterName, z.union([modelName, z.array(modelName).min(1).max(MAX_MODELS)])).optional(),
  /** Queens whose `command` jobs may name any public image, not only those in `images`; the worker pulls it. */
  any_image: z.array(z.custom<KeyId>(isKeyId, 'not a key id')).max(MAX_LIST).optional(),
  /** Queens whose jobs find again, in Docker, the folders they name in `needs.caches`. Elsewhere such a job runs without them. */
  caches: z.array(z.custom<KeyId>(isKeyId, 'not a key id')).max(MAX_LIST).optional(),
  /**
   * Queens whose jobs in Docker get, when they ask for it (`needs.docker`), a Docker daemon of their own. A queen
   * that is not here gets none: so does every queen of a worker of before, and such a job is not handed to it.
   */
  docker: z.array(z.custom<KeyId>(isKeyId, 'not a key id')).max(MAX_LIST).optional(),
  /**
   * The most a job may ask for there, in `needs.max_wall_s` and `needs.max_out_bytes`: one that asks for more is not handed
   * to it. A worker of before says nothing: it is handed such a job, and refuses it.
   */
  limits: z.object({ max_wall_s: z.number().int().positive(), max_out_bytes: z.number().int().positive() }).optional(),
  /** Its agents get the context a job brings (`run.context`, sealed: the node cannot tell which jobs do). A worker of before does not say it. */
  context: z.boolean().optional(),
  /** What a job that names no image finds in the worker's, as the worker declares it: nobody can check it. */
  image_notes: z.string().min(1).max(MAX_IMAGE_NOTES).optional(),
  /** Hosts the worker lets a job reach, or `any`. A job needing a host outside it does not fit. */
  egress: z.union([z.literal('any'), z.array(hostname).max(MAX_LIST)]).default([]),
  /** More hosts for the jobs of one queen, besides `egress`: each queen is told of its own only. */
  egress_for: z.record(z.string().refine(isKeyId, 'not a key id'), z.union([z.literal('any'), z.array(hostname).max(MAX_LIST)])).optional(),
  /** The names of the variables its owner lends to the `command` jobs of one queen: each queen is told of its own only. */
  env_for: z.record(z.string().refine(isKeyId, 'not a key id'), z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)).max(64)).optional(),
  /**
   * Per queen whose `command` jobs may bring a setup, which ones the worker runs: `any`, or those its owner said
   * yes to, each by the hash of its text (`setupId`). A queen that is not here gets none run: so does a worker of before.
   */
  setups_for: z.record(z.string().refine(isKeyId, 'not a key id'), z.union([z.literal('any'), z.array(sha256).max(MAX_LIST)])).optional(),
  /**
   * By job id: what the worker's owner let that job alone have, beyond all the rest, after it waited for it.
   * Hosts, an image and a setup the job itself names, so the node learns nothing from it.
   */
  grants: z
    .record(z.string().regex(/^[0-9a-f]{32}$/), z.object({ egress: z.array(hostname).max(64).optional(), image: z.string().max(512).optional(), setup: sha256.optional() }))
    .refine((grants) => Object.keys(grants).length <= MAX_LIST, 'too many')
    .optional(),
});
/** What a worker sends: fields with defaults may be left out. */
export type Offer = z.input<typeof OfferSchema>;
export type CheckedOffer = z.infer<typeof OfferSchema>;

export const ProgressSchema = z.object({
  /** `idle`: the work is delivered and the worker only keeps the workspace, for a follow-up. */
  phase: z.enum(['fetching', 'starting', 'running', 'collecting', 'idle']),
  /** The last lines the work printed. */
  tail: z.string().max(MAX_TAIL_CHARS).optional(),
  /**
   * The same lines of a sealed job, sealed for its queen (base64url): the node keeps them and
   * hands them on unread. A worker sends the same text again while the work prints nothing new.
   */
  sealed_tail: z.string().max(2 * MAX_TAIL_CHARS).regex(/^[A-Za-z0-9_-]*$/).optional(),
  /**
   * How much longer the worker keeps the job's folder for a follow-up: in phase `idle` from now, in `collecting` from
   * when its result is taken. A length and not an instant: two machines' clocks differ. A worker of before says nothing.
   */
  keep_ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type Progress = z.infer<typeof ProgressSchema>;

export const BeatSchema = z.object({
  /** Starts at 1 and grows with every heartbeat the worker sends; an older or repeated one changes nothing. */
  counter: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  progress: ProgressSchema,
  /** SHA-256 of delivered envelopes the worker has received. */
  acks: z.array(sha256).max(64).optional(),
});
export type Beat = z.infer<typeof BeatSchema>;

/** Checks an unsigned body. Throws `bad_request` naming the first field that is wrong. */
export function parseWire<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, what: string, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue === undefined || issue.path.length === 0 ? what : `${what}.${issue.path.join('.')}`;
  throw new NectaryError('bad_request', `invalid ${where}: ${issue?.message ?? 'wrong shape'}`);
}
