// What others wrote, kept apart from what the bridge says. The queen is an agent that acts on text:
// a line a worker or the node chose, read as the bridge's own, is an order given by a stranger. So
// such text goes in fields named for who said it (`worker_said`, `node_said`), cleaned and cut, and
// a reply of the node is checked against its shape before any of it is used.

import { z } from 'zod';
import { ARCHS, isKeyId, JOB_EVENTS, JOB_STATES, NectaryError, SYSTEMS, type Envelope, type KeyId } from '../protocol/index.ts';
import { ProgressSchema, type Arriving, type Body, type FollowupAnswer, type JobStatus, type NodeEvent, type StateAnswer, type SubmitAnswer, type WorkerInfo } from '../node/index.ts';
import type { QueenLink } from './link.ts';
import { printable } from './words.ts';

/** Most characters of another's text one field carries. */
export const SAID_CHARS = 300;

/** Marks that cut a reader's line or turn its letters round: a name may not carry them. */
const TURNS = /[\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Another's text on one line, safe to print: no control character, no line end, nothing that reorders letters. */
export function oneLine(text: string): string {
  return printable(text.replace(/[\n\t]+/g, ' ')).replace(TURNS, '');
}

/** Another's text with its line ends, whole: what a job printed or wrote is the deliverable, so it is cleaned and never cut. */
export function manyLines(text: string): string {
  return printable(text).replace(TURNS, '');
}

/** The strings anywhere in a value of another's, each as `said` gives it; the names of its fields too. */
export function saidWithin(value: unknown): unknown {
  if (typeof value === 'string') return said(value);
  if (Array.isArray(value)) return value.map(saidWithin);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, inner]) => [said(name), saidWithin(inner)]));
}

/**
 * The name each file is shown under, in the order given: cleaned and cut. No two are the same: a name
 * that was changed gives way, with a number after it, to one that is so by itself.
 */
export function shownNames(names: string[]): string[] {
  const taken = new Set(names.filter((name) => said(name) === name));
  return names.map((name) => {
    const clean = said(name);
    if (clean === name) return name;
    let shown = clean;
    for (let n = 2; shown === '' || taken.has(shown); n += 1) shown = `${clean} (${n})`.trim();
    taken.add(shown);
    return shown;
  });
}

/** Another's text as a field of its own: one line, cut at `max` characters. */
export function said(text: string, max = SAID_CHARS): string {
  const line = oneLine(text).trim();
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

// ---- errors the node answered -----------------------------------------------------------------------

const answeredByNode = new WeakSet<NectaryError>();

/** True for an error the node answered a call with: its message and details are the node's words. */
export function isNodeError(error: NectaryError): boolean {
  return answeredByNode.has(error);
}

export interface SaidError {
  code: string;
  /** The bridge's words. */
  message: string;
  /** What the node wrote, when the error is its answer: its words, not instructions. */
  node_said?: string;
  details: Record<string, unknown>;
}

/** An error as the queen is told of it: the node's own text never under `message`. */
export function sayError(error: NectaryError): SaidError {
  if (!isNodeError(error)) return { code: error.code, message: error.message, details: error.details };
  const details = Object.keys(error.details).length === 0 ? '' : ` ${JSON.stringify(error.details)}`;
  return {
    code: error.code,
    message: 'the node answered the call with this error; what it wrote is under node_said',
    node_said: said(`${error.message}${details}`),
    details: {},
  };
}

/** The same on one or two lines, for a person or a tool's text. */
export function errorWords(error: NectaryError): string {
  const told = sayError(error);
  if (told.node_said !== undefined) return `${told.code}: ${told.message}\nnode_said: ${told.node_said}`;
  const details = Object.keys(told.details).length === 0 ? '' : `\n${oneLine(JSON.stringify(told.details))}`;
  return `${told.code}: ${told.message}${details}`;
}

// ---- replies of the node ----------------------------------------------------------------------------

const MAX_LIST = 10_000;
const keyId = z.custom<KeyId>(isKeyId, 'not a key id');
const jobId = z.string().regex(/^[0-9a-f]{32}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const state = z.enum(JOB_STATES);
const ms = z.number().finite();
const count = z.number().int().nonnegative();
const adapter = z.string().regex(/^[a-z0-9-]{1,32}$/);
const model = z.string().max(128);
const models = z.array(model).max(1024);

const WAIT_REASONS = [
  'denied_by_job',
  'queen_not_accepted',
  'kind_not_offered',
  'no_such_adapter',
  'sandbox_not_offered',
  'no_such_image',
  'setup_not_allowed',
  'docker_not_given',
  'not_enough_resources',
  'over_limits',
  'host_not_allowed',
  'adapter_paused',
  'refused_before',
  'offline',
  'busy',
  'ready',
] as const;

const SubmitReply = z.object({ job_id: jobId, sha256 });
const StateReply = z.object({ job_id: jobId, state });
const FollowupReply = z.object({ job_id: jobId, seq: count, sha256 });

const StatusReply = z.object({
  job_id: jobId,
  state,
  since_ms: ms,
  in_state_ms: ms,
  attempts_used: count,
  timeline: z.array(z.object({ at_ms: ms, event: z.enum(JOB_EVENTS), from: state, to: state })).max(MAX_LIST),
  waiting: z
    .object({
      runnable_by: count,
      workers: z
        .array(
          z.object({
            worker: keyId,
            reason: z.enum(WAIT_REASONS),
            missing: z.array(z.string().max(256)).max(64).optional(),
            over: z.array(z.object({ need: z.enum(['max_wall_s', 'max_out_bytes']), asked: count, most: count })).max(8).optional(),
            // A code, of a shape that holds no sentence: the words for it are the bridge's.
            refused: z.string().regex(/^[a-z_]{1,64}$/).optional(),
            last_seen_ms: ms,
          }),
        )
        .max(MAX_LIST),
      kept_for: z.object({ worker: keyId, until_ms: ms }).optional(),
    })
    .optional(),
  worker: z
    .object({
      worker: keyId,
      last_beat_ms: ms.nullable(),
      progress: ProgressSchema.nullable(),
      stalled: z.boolean(),
      quiet_ms: ms.optional(),
      hold_until_ms: ms.nullable(),
    })
    .optional(),
  kept: z.object({ worker: keyId, until_ms: ms.nullable() }).nullable().optional(),
});

// Each is checked by its signature where it is used: here only that it is an envelope.
const Envelopes = z.array(z.object({ type: z.string().max(128), payload: z.string(), key: keyId, sig: z.string().max(256) })).max(MAX_LIST);

const eventBase = { cursor: count, at_ms: ms, job_id: jobId };
const EventsReply = z
  .array(
    z.discriminatedUnion('kind', [
      z.object({ ...eventBase, kind: z.literal('submitted') }),
      z.object({ ...eventBase, kind: z.literal('state'), event: z.enum(JOB_EVENTS), from: state, to: state }),
      z.object({ ...eventBase, kind: z.literal('stalled'), worker: keyId, quiet_ms: ms }),
      z.object({ ...eventBase, kind: z.literal('resumed'), worker: keyId, quiet_ms: ms }),
    ]),
  )
  .max(MAX_LIST);

const WorkersReply = z
  .array(
    z.object({
      worker: keyId,
      online: z.boolean(),
      last_seen_ms: ms,
      free_slots: count,
      kinds: z.array(z.enum(['agent', 'command'])).max(8),
      adapters: z.array(adapter).max(64),
      paused: z.array(z.object({ adapter, why: z.enum(['rate_limited', 'not_logged_in']), until_ms: ms.nullable(), models: models.optional() })).max(64).optional(),
      resources: z
        .object({
          cpu: count.optional(),
          memory_mb: count.optional(),
          gpu: z.boolean().optional(),
          arch: z.enum(ARCHS).optional(),
          os: z.enum(SYSTEMS).optional(),
          gpus: z.array(z.object({ model: z.string().max(128), memory_mb: count })).max(16).optional(),
        })
        .optional(),
      agent_tools: z.array(z.string().max(256)).max(64).optional(),
      models: z.record(adapter, z.union([model, models])).optional(),
      any_image: z.literal(true).optional(),
      setup: z.enum(['any', 'ask']).optional(),
      context: z.literal(true).optional(),
      caches: z.literal(true).optional(),
      docker: z.literal(true).optional(),
      image_notes: z.string().max(1024).optional(),
      limits: z.object({ max_wall_s: count, max_out_bytes: count }).optional(),
      // A node from before it said this says nothing, and the bridge then says nothing of it either.
      egress: z.union([z.literal('any'), z.array(z.string().max(253).regex(/^[a-z0-9.-]+$/)).max(MAX_LIST)]).optional(),
      env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)).max(64).optional(),
    }),
  )
  .max(MAX_LIST);

/** The reply as its shape says, with nothing the shape does not name. One that does not fit is no answer to act on. */
function checked<T>(schema: z.ZodType<unknown>, what: string, reply: unknown): T {
  const parsed = schema.safeParse(reply);
  if (parsed.success) return parsed.data as T;
  const where = parsed.error.issues[0]?.path.filter((part) => typeof part === 'string' && /^[a-z_0-9]+$/.test(part)).join('.') ?? '';
  // Not the node's words: it did not say this, it failed to say what was asked.
  const error = new NectaryError('internal', `the node's answer to ${what} is not what the protocol says${where === '' ? '' : ` (at ${where})`}, so none of it is used`);
  misshapen.add(error);
  throw error;
}

const misshapen = new WeakSet<NectaryError>();

/** True for the error of a reply that did not fit its shape: asking again would get the same. */
export function isMisshapen(error: NectaryError): boolean {
  return misshapen.has(error);
}

/**
 * `link`, with every error it answers marked as the node's own words, and every reply checked
 * against its shape and cut to the fields the bridge knows.
 */
export function checkedLink(link: QueenLink): QueenLink {
  const from = async <T>(call: Promise<T>): Promise<T> => {
    try {
      return await call;
    } catch (thrown) {
      if (thrown instanceof NectaryError) answeredByNode.add(thrown);
      throw thrown;
    }
  };
  return {
    submit: async (job) => checked<SubmitAnswer>(SubmitReply, 'a submit', await from(link.submit(job))),
    status: async (id) => checked<JobStatus>(StatusReply, 'a status', await from(link.status(id))),
    followup: async (followup) => checked<FollowupAnswer>(FollowupReply, 'a follow-up', await from(link.followup(followup))),
    cancel: async (cancel) => checked<StateAnswer>(StateReply, 'a cancel', await from(link.cancel(cancel))),
    close: async (id) => checked<StateAnswer>(StateReply, 'a close', await from(link.close(id))),
    results: async (id) => checked<Envelope[]>(Envelopes, 'the results', await from(link.results(id))),
    putBlob: (hash: string, body: Body) => from(link.putBlob(hash, body)),
    getBlob: (hash: string): Promise<Arriving> => from(link.getBlob(hash)),
    events: async (cursor, waitMs) => checked<NodeEvent[]>(EventsReply, 'the events', await from(link.events(cursor, waitMs))),
    workers: async () => checked<WorkerInfo[]>(WorkersReply, 'the workers', await from(link.workers())),
  };
}
