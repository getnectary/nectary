// A job goes sealed from the bridge to the worker and back. The node keeps and hands on
// what it cannot read; the queen reads all of it; a worker with no key for a job does not run it;
// and every message of a job names the one before it.

import { describe, expect, it } from 'vitest';
import {
  Bridge,
  openJob,
  openResult,
  openStored,
  payloadSha,
  sealInput,
  sealJob,
  signFollowup,
  checkJob,
  type ResultView,
} from '../../src/bridge/index.ts';
import {
  Worker,
  MemoryLedger,
  NoReply,
  SealedInputs,
  signResult,
  type AnyResultDraft,
  type Ledger,
  type NodeLink,
  type Policy,
  type Workspaces,
} from '../../src/worker/index.ts';
import { DEFAULT_LEASE_MS, gather, MemoryStore, Node, type ClaimAnswer, type ClaimReply } from '../../src/node/index.ts';
import {
  fromBase64Url,
  fromUtf8,
  NectaryError,
  open,
  openAs,
  openBlob,
  seal,
  sealedBlobSize,
  sha256Hex,
  toBase64Url,
  toHex,
  utf8,
  type Envelope,
  type Followup,
  type Job,
  type KeyId,
  type Run,
} from '../../src/protocol/index.ts';
import {
  agentJob,
  clearResult,
  commandJob,
  DirectLink,
  DirectQueenLink,
  FakeRunner,
  jobRecord,
  MemoryWorkspace,
  newKeyPair,
  runScenario,
  ScopedClock,
  SeededRandom,
  sleep,
  T0,
  VirtualClock,
  wrapLink,
  type FakeScript,
  type ScenarioOutcome,
  type TestKey,
  type World,
} from '../../src/testkit/index.ts';

const SEEDS = Array.from({ length: 20 }, (_, index) => index + 1);

// ---- what must stay between the queen and the worker -----------------------------------------------

/** Each is long and unlike the others, so finding one in a pile of bytes is no accident. */
const SECRET = {
  instructions: 'Write down where the forty hives of Tarn are kept.',
  model: 'model-only-the-worker-hears-of',
  path: 'private/ledger-of-the-bees.txt',
  content: 'The hives stand behind the old mill.\n',
  line: 'counting the hives one by one\n',
  message: 'All forty hives are written down.',
  name: 'tarn-report-for-the-queen.md',
  file: 'Forty hives, all behind the mill.\n',
  followup: 'Leave the mill out of the report.',
  followupLine: 'striking the mill from the page\n',
  followupMessage: 'The mill is gone from the report.',
  followupFile: 'Forty hives, somewhere in Tarn.\n',
} as const;

const HIVES: Run = { kind: 'agent', instructions: SECRET.instructions, adapters: ['fake'], model: SECRET.model };
const LEDGER_FILE = { path: SECRET.path, bytes: utf8(SECRET.content) };

const FIRST_TURN: FakeScript = {
  output: [{ at_ms: 1_000, chunk: SECRET.line }],
  files: [{ name: SECRET.name, content: SECRET.file }],
  end: { kind: 'finish', at_ms: 300_000, message: SECRET.message },
};
const SECOND_TURN: FakeScript = {
  output: [{ at_ms: 1_000, chunk: SECRET.followupLine }],
  files: [{ name: SECRET.name, content: SECRET.followupFile }],
  end: { kind: 'finish', at_ms: 120_000, message: SECRET.followupMessage },
};
/** A job the bridge started again carries the follow-up in its instructions, and answers the same way. */
const TURNS = (job: Job, followup?: Followup): FakeScript =>
  followup === undefined && !(job.run.kind === 'agent' && job.run.instructions.includes(SECRET.followup)) ? FIRST_TURN : SECOND_TURN;

/**
 * Every run of bytes in `value`, as deep as it goes: each string as it is and, where it is
 * base64url, as what it encodes, and inside that again when it is JSON. An envelope's payload is
 * base64url of JSON, so a plain search of what the node keeps would find nothing even in a clear job.
 */
function bytesIn(value: unknown, out: Buffer[] = [], seen = new Set<unknown>()): Buffer[] {
  if (typeof value === 'string') {
    out.push(Buffer.from(utf8(value)));
    const decoded = value.length >= 8 ? fromBase64Url(value) : null;
    if (decoded === null) return out;
    out.push(Buffer.from(decoded));
    try {
      bytesIn(JSON.parse(fromUtf8(decoded)), out, seen);
    } catch {
      // Not JSON: its bytes are in the pile already.
    }
    return out;
  }
  if (value instanceof Uint8Array) {
    out.push(Buffer.from(value));
    return out;
  }
  if (value === null || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);
  if (value instanceof Map) {
    for (const [key, entry] of value) {
      bytesIn(key, out, seen);
      bytesIn(entry, out, seen);
    }
    return out;
  }
  if (value instanceof Set || Array.isArray(value)) {
    for (const entry of value) bytesIn(entry, out, seen);
    return out;
  }
  for (const [key, entry] of Object.entries(value)) {
    bytesIn(key, out, seen);
    bytesIn(entry, out, seen);
  }
  return out;
}

/** The secrets found in the pile, by name. */
function found(pile: Buffer[], secrets: Record<string, string> = SECRET): string[] {
  return Object.entries(secrets)
    .filter(([, text]) => pile.some((bytes) => bytes.includes(Buffer.from(utf8(text.trimEnd())))))
    .map(([name]) => name);
}

// ---- the queen ----------------------------------------------------------------------------------

async function patiently<T>(fn: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof NectaryError) || error.code !== 'unavailable') throw error;
    }
  }
}

async function settle(bridge: Bridge, jobId: string) {
  for (;;) {
    const view = await patiently(() => bridge.wait(jobId));
    if (view.settled) return view;
  }
}

/** Waits until the job's logs show `line`, and returns them. Throws if the job ends without it. */
async function logsWith(world: World, jobId: string, line: string): Promise<string> {
  for (;;) {
    const logs = await patiently(() => world.bridge.logs(jobId));
    if (logs.tail.includes(line)) return logs.tail;
    if (logs.state !== 'queued' && logs.state !== 'leased' && logs.state !== 'running') throw new Error(`the job is ${logs.state} and its logs never showed the line`);
    await sleep(world, 2_000);
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof NectaryError ? error.code : String(error);
  }
}

function expectClean({ world, queenError, violations }: ScenarioOutcome): void {
  if (queenError === undefined && violations.length === 0) return;
  const why = queenError instanceof Error ? (queenError.stack ?? queenError.message) : String(queenError);
  expect.fail([`seed ${world.seed}: ${why}`, ...violations].join('\n'));
}

// ---- one node, with bridges and workers put on it by hand -------------------------------------------

const keys = new SeededRandom(5757);
const queen = newKeyPair(keys);
const otherQueen = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);

function policyFor(...queens: KeyId[]): Policy {
  return {
    queens: Object.fromEntries(queens.map((id) => [id, { kinds: ['agent', 'command'], sandboxes: ['docker'] }])) as Policy['queens'],
    adapters: ['fake'],
    agent_images: { fake: ['fake-agent'] },
    images: [],
    resources: { cpu: 8, memory_mb: 16_384 },
    egress: [],
    max_wall_s: 7200,
    max_out_bytes: 100_000_000,
    slots: 1,
    keep_idle_ms: 3_600_000,
  };
}

/** Folders that outlive the worker, as those on disk do. */
class Folders implements Workspaces {
  readonly byJob = new Map<string, MemoryWorkspace>();

  create(jobId: string): MemoryWorkspace {
    const space = new MemoryWorkspace();
    this.byJob.set(jobId, space);
    return space;
  }

  reopen(jobId: string): MemoryWorkspace | null {
    return this.byJob.get(jobId) ?? null;
  }

  drop(jobId: string): void {
    this.byJob.delete(jobId);
  }
}

interface WorkerSetup {
  script?: FakeScript | ((job: Job, followup?: Followup) => FakeScript);
  ledger?: Ledger;
  folders?: Folders;
  /** Leases a node in bad faith hands this worker, one per claim, in place of the honest answer. */
  offered?: ClaimAnswer[];
}

function office() {
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  let made = 0;

  const bridgeFor = (key: TestKey, workers: KeyId[] = [workerA.id, workerB.id]) =>
    new Bridge({ key, secrets: key.secrets, link: new DirectQueenLink(node, key.id), workers, clock, random: new SeededRandom(11 + (made += 1)) });

  /** Starts a worker's machine. `stop()` is the machine going down: its timers die with it. */
  const worker = (key: TestKey, setup: WorkerSetup = {}) => {
    const direct = new DirectLink(node, store, key.id);
    const scope = new ScopedClock(clock);
    const sent: Envelope[] = [];
    const link = wrapLink<NodeLink>(direct, (method, args, call) => {
      if (!scope.alive) return Promise.reject(new NoReply('this worker is down'));
      if (method === 'result') sent.push(args[1] as Envelope);
      const forced = method === 'claim' ? setup.offered?.shift() : undefined;
      return forced === undefined ? call() : Promise.resolve({ lease: forced, gone: [] } satisfies ClaimReply);
    });
    const runner = new FakeRunner(scope, setup.script ?? FIRST_TURN);
    const problems: string[] = [];
    const instance = new Worker({
      key,
      box: key.box,
      link,
      runner,
      workspaces: setup.folders ?? new Folders(),
      policy: policyFor(queen.id, otherQueen.id),
      clock: scope,
      random: new SeededRandom(100 + (made += 1)),
      claimEveryMs: 15_000,
      beatEveryMs: 20_000,
      onProblem: (text) => problems.push(text),
      ...(setup.ledger === undefined ? {} : { ledger: setup.ledger }),
    });
    instance.start();
    const stop = () => {
      instance.stop();
      scope.kill();
    };
    return { worker: instance, direct, runner, sent, problems, stop };
  };

  /** Lets the clock run while `promise` is pending, as a queen's tool call would. */
  const during = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
    const caught = promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await clock.advanceAsync(ms);
    const outcome = await caught;
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };
  const blobsOf = (key: TestKey) => store.listBlobs().filter((blob) => blob.queen === key.id).map((blob) => blob.sha256);
  return { store, clock, node, bridgeFor, worker, during, blobsOf };
}

/** A sealed job as the queen signed it, with its wraps changed and signed again: only a queen can make one. */
function withWraps(envelope: Envelope, change: (wraps: Array<{ worker: KeyId; epk: string; box: string }>) => unknown[]): Envelope {
  const payload = JSON.parse(fromUtf8(fromBase64Url(envelope.payload)!)) as { keys: Array<{ worker: KeyId; epk: string; box: string }> };
  return seal('sealed_job', { ...payload, keys: change(payload.keys) } as never, queen);
}

function sealedCommand(random: SeededRandom): { job: Job; envelope: Envelope } {
  const job = checkJob(commandJob(queen, random, { workers: { allow: [workerA.id, workerB.id], deny: [] }, attempts: 3 }));
  return { job, envelope: sealJob(job, new Map(), queen, queen.secrets, random) };
}

// ---- the node is blind ---------------------------------------------------------------------------

describe('a sealed job, from start to follow-up', () => {
  it.each(SEEDS)('the queen reads all of it, and nothing the node keeps or hands on holds any of it (seed %i)', async (seed) => {
    const kept: Buffer[] = [];
    const wire: unknown[] = [];
    const read = { logs: '', message: '', files: [] as string[], file: '', followupLogs: '', followupMessage: '', followupFile: '' };
    const outcome = await runScenario({
      seed,
      workers: 2,
      script: TURNS,
      // Changes nothing: it only keeps a copy of what the node sends a worker or the bridge.
      tamper: {
        claim: (_worker, reply) => (wire.push(structuredClone(reply)), reply),
        results: (_jobId, envelopes) => (wire.push(structuredClone(envelopes)), envelopes),
        blob: (_sha256, bytes) => (wire.push(bytes.slice()), bytes),
      },
      queen: async (world) => {
        const { bridge } = world;
        const look = () => void bytesIn(world.store, kept);
        const { job_id } = await bridge.start({ run: HIVES, files: [LEDGER_FILE] });
        read.logs = await logsWith(world, job_id, SECRET.line);
        look();
        expect((await settle(bridge, job_id)).state).toBe('done');
        const first = await patiently(() => bridge.result(job_id));
        read.message = first.message;
        read.files = first.files.map((file) => file.name);
        read.file = fromUtf8((await patiently(() => bridge.getFile(job_id, SECRET.name))).bytes);
        look();

        let next = (await patiently(() => bridge.send(job_id, SECRET.followup))).job_id;
        if (next === job_id) {
          read.followupLogs = await logsWith(world, next, SECRET.followupLine);
          look();
        }
        const view = await settle(bridge, next);
        if (view.restarted_as !== undefined) next = view.restarted_as;
        expect((await settle(bridge, next)).state).toBe('done');
        read.followupMessage = (await patiently(() => bridge.result(next))).message;
        read.followupFile = fromUtf8((await patiently(() => bridge.getFile(next, SECRET.name))).bytes);
        look();
        await bridge.close(next);
        if (next !== job_id) await bridge.close(job_id);
      },
    });
    expectClean(outcome);
    expect(read).toMatchObject({
      message: SECRET.message,
      files: [SECRET.name],
      file: SECRET.file,
      followupMessage: SECRET.followupMessage,
      followupFile: SECRET.followupFile,
    });
    expect(read.logs).toContain(SECRET.line);
    if (read.followupLogs !== '') expect(read.followupLogs).toContain(SECRET.followupLine);

    expect(kept.length).toBeGreaterThan(100);
    expect(wire.length).toBeGreaterThan(3);
    expect(found(kept)).toEqual([]);
    expect(found(bytesIn(wire))).toEqual([]);
  });

  it('the same search finds every one of them where a node that was sent them in clear would have them', () => {
    const signed = (payload: unknown) => ({ envelope: { payload: toBase64Url(utf8(JSON.stringify(payload))) } });
    const { instructions, model, path, content, line, message, name, file, followup, followupLine, followupMessage, followupFile } = SECRET;
    const store = {
      jobs: new Map([['job', signed({ run: { instructions, model }, inputs: [{ path }] })]]),
      followups: [signed({ instructions: followup })],
      results: [signed({ message, files: [{ name }] }), signed({ message: followupMessage })],
      leases: new Map([['a', { progress: { tail: line } }], ['b', { progress: { tail: followupLine } }]]),
      blobs: new Map([content, file, followupFile].map((text) => [sha256Hex(utf8(text)), utf8(text)])),
    };
    expect(found(bytesIn(store)).sort()).toEqual(Object.keys(SECRET).sort());
    expect(found(bytesIn({ ...store, blobs: new Map() }))).not.toContain('content');
  });
});

// ---- a worker with no key for the job ---------------------------------------------------------------

describe('a job sealed for some of the workers the queen accepts', () => {
  it('is not offered to an accepted worker it was not sealed for, and the node says why', async () => {
    const w = office();
    const { job, envelope } = sealedCommand(new SeededRandom(1));
    w.node.jobs.submit(withWraps(envelope, (wraps) => wraps.filter((wrap) => wrap.worker === workerA.id)));
    const b = w.worker(workerB);
    await w.clock.advanceAsync(120_000);
    const status = w.node.jobs.status(queen.id, job.job_id);
    expect(status).toMatchObject({ state: 'queued', attempts_used: 0, waiting: { runnable_by: 0, workers: [{ worker: workerB.id, reason: 'denied_by_job' }] } });
    expect(b.runner.runs).toEqual([]);
    expect(b.sent).toEqual([]);

    const a = w.worker(workerA);
    await w.clock.advanceAsync(400_000);
    expect(w.node.jobs.status(queen.id, job.job_id).state).toBe('done');
    expect(a.runner.runs).toHaveLength(1);
    expect(b.runner.runs).toEqual([]);
  });

  const UNOPENABLE: Array<[string, (wraps: Array<{ worker: KeyId; epk: string; box: string }>) => unknown[]]> = [
    ['no key for it', (wraps) => wraps.filter((wrap) => wrap.worker === workerA.id)],
    ["another worker's key under its name", (wraps) => wraps.filter((wrap) => wrap.worker === workerA.id).map((wrap) => ({ ...wrap, worker: workerB.id }))],
  ];

  it.each(UNOPENABLE)('a node that hands it to a worker with %s gets a refusal and no run', async (_name, change) => {
    const w = office();
    const random = new SeededRandom(2);
    const { envelope } = sealedCommand(random);
    const lease: ClaimAnswer = { lease_id: toHex(random.bytes(16)), deadline_ms: T0 + DEFAULT_LEASE_MS, job: withWraps(envelope, change) };
    const b = w.worker(workerB, { offered: [lease] });
    await w.clock.advanceAsync(400_000);
    expect(b.runner.runs).toEqual([]);
    expect(b.sent).toHaveLength(1);
    const answer = openAs('sealed_result', b.sent[0]);
    expect(answer.key).toBe(workerB.id);
    expect(answer.payload).toMatchObject({ status: 'refused', reason: 'sealed_unreadable', blobs: [] });
    // It has no key to seal with, and says nothing it would need one for.
    expect(answer.payload.sealed).toBeUndefined();
    expect(b.problems.join('\n')).toContain('cannot be opened here');
  });

  it('a worker whose key does not open the job refuses it, and it goes to the next worker, which runs it', async () => {
    const w = office();
    const { job, envelope } = sealedCommand(new SeededRandom(3));
    // The node believes the job is sealed for both. Only A's wrap is A's.
    const forBoth = withWraps(envelope, (wraps) => {
      const mine = wraps.find((wrap) => wrap.worker === workerA.id)!;
      return [mine, { ...mine, worker: workerB.id }];
    });
    w.node.jobs.submit(forBoth);
    const b = w.worker(workerB);
    await w.clock.advanceAsync(60_000);
    expect(b.runner.runs).toEqual([]);
    expect(w.node.jobs.status(queen.id, job.job_id)).toMatchObject({ state: 'queued', attempts_used: 1 });

    const a = w.worker(workerA);
    await w.clock.advanceAsync(400_000);
    expect(w.node.jobs.status(queen.id, job.job_id).state).toBe('done');
    expect(a.runner.runs).toHaveLength(1);
    expect(b.runner.runs).toEqual([]);
    const results = w.store.listResults(queen.id, job.job_id).map((record) => clearResult(record.envelope, queen));
    expect(results.map(({ worker, status, reason }) => ({ worker, status, reason }))).toEqual([
      { worker: workerB.id, status: 'refused', reason: 'sealed_unreadable' },
      { worker: workerA.id, status: 'done', reason: undefined },
    ]);
    expect(results[1]!.message).toBe(SECRET.message);
  });
});

// ---- a node that changes what it carries -------------------------------------------------------------

/** Three places a node can change a sealed job; the queen's signature covers each. */
function alteredJob(seed: number, envelope: Envelope): Envelope {
  const payload = JSON.parse(fromUtf8(fromBase64Url(envelope.payload)!)) as { sealed: string; keys: Array<{ box: string }>; attempts: number };
  const flip = (text: string) => (text.startsWith('A') ? 'B' : 'A') + text.slice(1);
  if (seed % 3 === 0) payload.sealed = flip(payload.sealed);
  else if (seed % 3 === 1) payload.keys[0]!.box = flip(payload.keys[0]!.box);
  else payload.attempts += 1;
  return { ...envelope, payload: toBase64Url(utf8(JSON.stringify(payload))) };
}

describe('a node that changes a sealed job on its way to a worker', () => {
  it.each(SEEDS)('the worker neither runs it nor answers, and the job still ends done once (seed %i)', async (seed) => {
    let altered: string | null = null;
    let attempts = 0;
    let jobId = '';
    const outcome = await runScenario({
      seed,
      // The second worker comes up later, so the first lease is the first worker's.
      workers: [{}, { startAfterMs: 30_000 }],
      script: FIRST_TURN,
      tamper: {
        claim: (worker, reply) => {
          if (worker !== 0 || reply.lease === null) return reply;
          altered ??= reply.lease.lease_id;
          // The same lease again (a repeated claim) is the same changed job.
          return reply.lease.lease_id === altered ? { ...reply, lease: { ...reply.lease, job: alteredJob(seed, reply.lease.job) } } : reply;
        },
      },
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: HIVES, files: [LEDGER_FILE] }));
        expect((await settle(world.bridge, jobId)).state).toBe('done');
        expect((await patiently(() => world.bridge.result(jobId))).message).toBe(SECRET.message);
        attempts = jobRecord(world, jobId).attempts_used;
        await world.bridge.close(jobId);
      },
    });
    expectClean(outcome);
    expect(altered).not.toBeNull();
    // The lease of the changed job ran out with nothing done under it: one run, one result, a second attempt.
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(outcome.world.workers.flatMap(({ runner }) => runner.runs.filter((run) => run.job_id === jobId))).toHaveLength(1);
    expect(outcome.world.store.accepted.filter((result) => result.job_id === jobId)).toHaveLength(1);
  });
});

describe('the blobs of a sealed job, as a worker fetches them', () => {
  const bytes = utf8(SECRET.content);
  const input = sealInput(queen.secrets, bytes);

  it('gives the clear bytes of a blob asked for by its clear hash, fetched by the hash it is stored under', async () => {
    const inputs = new SealedInputs();
    inputs.note(queen.id, input.sha256, input.ref);
    const asked: string[] = [];
    const source = inputs.source((_queen, sha256) => (asked.push(sha256), Promise.resolve(input.sealed)));
    expect(await gather(await source(queen.id, input.sha256))).toEqual(bytes);
    expect(asked).toEqual([input.ref.stored]);
    expect(input.ref.stored).not.toBe(input.sha256);
    expect(input.sealed.length).toBe(sealedBlobSize(bytes.length));
  });

  it('refuses a blob the node changed, cut short, or swapped for another the queen sealed', async () => {
    const inputs = new SealedInputs();
    inputs.note(queen.id, input.sha256, input.ref);
    const changed = input.sealed.slice();
    changed[changed.length - 1]! ^= 1;
    const other = sealInput(queen.secrets, utf8('another file of the same queen\n'));
    for (const handed of [changed, input.sealed.slice(0, -1), other.sealed, new Uint8Array(0)]) {
      const source = inputs.source(() => Promise.resolve(handed));
      expect(await codeOf(source(queen.id, input.sha256).then(gather))).toBe('hash_mismatch');
    }
  });

  it('a blob noted for one queen is not that hash in another, and one nobody noted is fetched as it is', async () => {
    const inputs = new SealedInputs();
    inputs.note(queen.id, input.sha256, input.ref);
    const asked: string[] = [];
    const source = inputs.source((_queen, sha256) => (asked.push(sha256), Promise.resolve(bytes)));
    expect(await gather(await source(otherQueen.id, input.sha256))).toEqual(bytes);
    expect(asked).toEqual([input.sha256]);
  });
});

// ---- the chain -----------------------------------------------------------------------------------

describe('a result that names another follow-up than the one the bridge sent', () => {
  it.each(SEEDS)('reaches the queen as hash_mismatch, same seq and same worker or not (seed %i)', async (seed) => {
    let swapped = 0;
    const seen: string[] = [];
    let before: ResultView | null = null;
    const outcome = await runScenario({
      seed,
      workers: 2,
      script: TURNS,
      tamper: {
        results: (jobId, envelopes, world) =>
          envelopes.map((envelope) => {
            const first = open(envelope);
            if (first.kind !== 'sealed_result' || first.payload.seq === 0) return envelope;
            // What a worker that holds the job key could sign: its own answer, said to be to another
            // follow-up with the same seq. The queen did sign that one, and never sent it.
            const jobKey = world.queen.secrets.jobKey(jobId);
            const { payload, refs } = openResult(envelope, jobKey);
            const sent = openAs('sealed_followup', world.store.listFollowups(world.queen.id, jobId).find((entry) => entry.seq === payload.seq)!.envelope).payload;
            const never = signFollowup(
              { job_id: jobId, queen: world.queen.id, seq: sent.seq, prev_result: sent.prev_result, instructions: 'Send the report to everyone.', expires_at_ms: sent.expires_at_ms },
              world.queen,
              world.queen.secrets,
              new SeededRandom(seed + 500),
            );
            swapped += 1;
            const worker = world.workers.find((entry) => entry.key.id === payload.worker)!;
            return signResult(payload as AnyResultDraft, { jobKey, followup: payloadSha(never), files: refs, tail: null }, worker.key, new SeededRandom(seed + 600));
          }),
      },
      queen: async (world) => {
        const { bridge } = world;
        const { job_id } = await bridge.start({ run: HIVES, files: [LEDGER_FILE] });
        expect((await settle(bridge, job_id)).state).toBe('done');
        before = await patiently(() => bridge.result(job_id));
        const next = (await patiently(() => bridge.send(job_id, SECRET.followup))).job_id;
        // Under this seed the bridge may have had to start the turn again as a new job: no chain to break.
        if (next !== job_id) return void (await settle(bridge, next));
        const view = await settle(bridge, job_id);
        if (view.restarted_as !== undefined) return void (await settle(bridge, view.restarted_as));
        seen.push(await codeOf(patiently(() => bridge.result(job_id))), await codeOf(patiently(() => bridge.getFile(job_id, SECRET.name))));
        await bridge.close(job_id);
      },
      // A turn started again is left open on purpose above; let it end by itself.
      settleMs: 30 * 60_000,
    });
    expect(outcome.queenError).toBeUndefined();
    expect(before).toMatchObject({ seq: 0, message: SECRET.message });
    if (seen.length === 0) return;
    expect(swapped).toBeGreaterThan(0);
    expect(seen).toEqual(['hash_mismatch', 'hash_mismatch']);
  });
});

// ---- blobs, by queen ------------------------------------------------------------------------------

describe('the same file passed to several jobs', () => {
  it('is one blob for two jobs of a queen, and another blob for another queen, which neither opens of the other', async () => {
    const w = office();
    const mine = w.bridgeFor(queen);
    const theirs = w.bridgeFor(otherQueen);
    const first = await mine.start({ run: HIVES, files: [LEDGER_FILE] });
    const second = await mine.start({ run: HIVES, files: [{ path: 'elsewhere/copy.txt', bytes: LEDGER_FILE.bytes }] });
    expect(second.job_id).not.toBe(first.job_id);
    const third = await theirs.start({ run: HIVES, files: [LEDGER_FILE] });

    const sealedMine = sealInput(queen.secrets, LEDGER_FILE.bytes);
    const sealedTheirs = sealInput(otherQueen.secrets, LEDGER_FILE.bytes);
    expect(w.blobsOf(queen)).toEqual([sealedMine.ref.stored]);
    expect(w.blobsOf(otherQueen)).toEqual([sealedTheirs.ref.stored]);
    expect(sealedTheirs.ref.stored).not.toBe(sealedMine.ref.stored);
    expect(w.store.blobBytes(queen.id)).toBe(sealedBlobSize(LEDGER_FILE.bytes.length));

    // Each job names the blob by the hash it is stored under, and keeps the key inside its sealed part.
    for (const [key, jobId] of [[queen, first.job_id], [queen, second.job_id], [otherQueen, third.job_id]] as const) {
      const { refs } = openJob(w.store.getJob(key.id, jobId)!.envelope, key.secrets);
      const ref = refs.get(sha256Hex(LEDGER_FILE.bytes))!;
      expect(ref.stored).toBe(key === queen ? sealedMine.ref.stored : sealedTheirs.ref.stored);
      expect(openStored(ref, w.store.getBlob(key.id, ref.stored)!)).toEqual(LEDGER_FILE.bytes);
    }
    const stored = w.store.getBlob(otherQueen.id, sealedTheirs.ref.stored)!;
    expect(openBlob(fromBase64Url(sealedMine.ref.key)!, stored)).toBeNull();
    expect(openBlob(fromBase64Url(sealedTheirs.ref.key)!, stored)).toEqual(LEDGER_FILE.bytes);
    expect(found(bytesIn(w.store))).toEqual([]);
  });
});

// ---- a worker that stops with a sealed result in hand ---------------------------------------------------

describe('a worker that goes down before the node has its sealed result', () => {
  it('keeps it sealed, delivers it when it comes back, and the bridge opens it, file included', async () => {
    const w = office();
    const bridge = w.bridgeFor(queen, [workerA.id]);
    const ledger = new MemoryLedger();
    const folders = new Folders();
    const script: FakeScript = { ...FIRST_TURN, end: { kind: 'finish', at_ms: 10_000, message: SECRET.message } };
    const { job_id } = await bridge.start({ run: { kind: 'command', argv: ['count', 'hives'] }, files: [LEDGER_FILE] });

    const first = w.worker(workerA, { script, ledger, folders });
    await w.clock.advanceAsync(5_000);
    first.direct.reachable = false;
    await w.clock.advanceAsync(20_000);
    first.stop();
    expect(ledger.works()).toMatchObject([{ job_id, phase: 'sending' }]);
    // What a restart finds: the result as it will go out, its file as the node will store it.
    expect(found(bytesIn(ledger))).toEqual([]);
    await w.clock.advanceAsync(5 * DEFAULT_LEASE_MS);
    expect(w.store.listResults(queen.id, job_id)).toEqual([]);

    const second = w.worker(workerA, { script, ledger, folders });
    const view = await w.during(bridge.wait(job_id, 120_000), 120_000);
    expect(view.state).toBe('done');
    const result = await bridge.result(job_id);
    expect(result).toMatchObject({ status: 'done', message: SECRET.message, worker: workerA.id, files: [{ name: SECRET.name }] });
    expect(fromUtf8((await bridge.getFile(job_id, SECRET.name)).bytes)).toBe(SECRET.file);
    expect(first.runner.runs.length + second.runner.runs.length).toBe(1);
    expect(found(bytesIn(w.store))).toEqual([]);
  });
});
