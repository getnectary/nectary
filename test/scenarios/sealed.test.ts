// Task 57: a job goes sealed from the bridge to the donor and back. The node keeps and hands on
// what it cannot read; the queen reads all of it; a donor with no key for a job does not run it;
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
  Donor,
  MemoryLedger,
  NoReply,
  SealedInputs,
  signResult,
  type AnyResultDraft,
  type Ledger,
  type NodeLink,
  type Policy,
  type Workspaces,
} from '../../src/donor/index.ts';
import { DEFAULT_LEASE_MS, MemoryStore, Node, type ClaimAnswer, type ClaimReply } from '../../src/node/index.ts';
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
  DirectProjectLink,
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

// ---- what must stay between the queen and the donor -----------------------------------------------

/** Each is long and unlike the others, so finding one in a pile of bytes is no accident. */
const SECRET = {
  instructions: 'Write down where the forty hives of Tarn are kept.',
  model: 'model-only-the-donor-hears-of',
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

// ---- one node, with bridges and donors put on it by hand -------------------------------------------

const keys = new SeededRandom(5757);
const project = newKeyPair(keys);
const otherProject = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);

function policyFor(...projects: KeyId[]): Policy {
  return {
    projects: Object.fromEntries(projects.map((id) => [id, { kinds: ['agent', 'command'], sandboxes: ['docker'] }])) as Policy['projects'],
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

/** Folders that outlive the donor, as those on disk do. */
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

interface DonorSetup {
  script?: FakeScript | ((job: Job, followup?: Followup) => FakeScript);
  ledger?: Ledger;
  folders?: Folders;
  /** Leases a node in bad faith hands this donor, one per claim, in place of the honest answer. */
  offered?: ClaimAnswer[];
}

function office() {
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  let made = 0;

  const bridgeFor = (key: TestKey, donors: KeyId[] = [donorA.id, donorB.id]) =>
    new Bridge({ key, secrets: key.secrets, link: new DirectProjectLink(node, key.id), donors, clock, random: new SeededRandom(11 + (made += 1)) });

  /** Starts a donor's machine. `stop()` is the machine going down: its timers die with it. */
  const donor = (key: TestKey, setup: DonorSetup = {}) => {
    const direct = new DirectLink(node, store, key.id);
    const scope = new ScopedClock(clock);
    const sent: Envelope[] = [];
    const link = wrapLink<NodeLink>(direct, (method, args, call) => {
      if (!scope.alive) return Promise.reject(new NoReply('this donor is down'));
      if (method === 'result') sent.push(args[1] as Envelope);
      const forced = method === 'claim' ? setup.offered?.shift() : undefined;
      return forced === undefined ? call() : Promise.resolve({ lease: forced, gone: [] } satisfies ClaimReply);
    });
    const runner = new FakeRunner(scope, setup.script ?? FIRST_TURN);
    const problems: string[] = [];
    const instance = new Donor({
      key,
      box: key.box,
      link,
      runner,
      workspaces: setup.folders ?? new Folders(),
      policy: policyFor(project.id, otherProject.id),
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
    return { donor: instance, direct, runner, sent, problems, stop };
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
  const blobsOf = (key: TestKey) => store.listBlobs().filter((blob) => blob.project === key.id).map((blob) => blob.sha256);
  return { store, clock, node, bridgeFor, donor, during, blobsOf };
}

/** A sealed job as the project signed it, with its wraps changed and signed again: only a project can make one. */
function withWraps(envelope: Envelope, change: (wraps: Array<{ donor: KeyId; epk: string; box: string }>) => unknown[]): Envelope {
  const payload = JSON.parse(fromUtf8(fromBase64Url(envelope.payload)!)) as { keys: Array<{ donor: KeyId; epk: string; box: string }> };
  return seal('sealed_job', { ...payload, keys: change(payload.keys) } as never, project);
}

function sealedCommand(random: SeededRandom): { job: Job; envelope: Envelope } {
  const job = checkJob(commandJob(project, random, { donors: { allow: [donorA.id, donorB.id], deny: [] }, attempts: 3 }));
  return { job, envelope: sealJob(job, new Map(), project, project.secrets, random) };
}

// ---- the node is blind ---------------------------------------------------------------------------

describe('a sealed job, from start to follow-up', () => {
  it.each(SEEDS)('the queen reads all of it, and nothing the node keeps or hands on holds any of it (seed %i)', async (seed) => {
    const kept: Buffer[] = [];
    const wire: unknown[] = [];
    const read = { logs: '', message: '', files: [] as string[], file: '', followupLogs: '', followupMessage: '', followupFile: '' };
    const outcome = await runScenario({
      seed,
      donors: 2,
      script: TURNS,
      // Changes nothing: it only keeps a copy of what the node sends a donor or the bridge.
      tamper: {
        claim: (_donor, reply) => (wire.push(structuredClone(reply)), reply),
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

  it('the same search finds every one of them in a job sent in clear, as jobs were before', async () => {
    const w = office();
    const draft = agentJob(project, keys, { run: HIVES, inputs: [{ kind: 'blob', sha256: sha256Hex(LEDGER_FILE.bytes), size: LEDGER_FILE.bytes.length, path: SECRET.path }] });
    w.store.putBlob(project.id, sha256Hex(LEDGER_FILE.bytes), LEDGER_FILE.bytes);
    w.node.jobs.submit(seal('job', draft, project));
    const kept: Buffer[] = [];
    w.donor(donorA, { script: TURNS });
    await w.clock.advanceAsync(60_000);
    bytesIn(w.store, kept);
    await w.clock.advanceAsync(300_000);
    expect(w.node.jobs.status(project.id, draft.job_id).state).toBe('done');
    const [result] = w.store.listResults(project.id, draft.job_id);
    const followup = { job_id: draft.job_id, project: project.id, seq: 1, prev_result: result!.sha256, instructions: SECRET.followup, expires_at_ms: T0 + 3_600_000 };
    w.node.jobs.followup(seal('followup', followup, project));
    // The log lines are in the store only while the turn runs: look often.
    for (let step = 0; step < 18; step += 1) {
      await w.clock.advanceAsync(10_000);
      bytesIn(w.store, kept);
    }
    expect(found(kept).sort()).toEqual(Object.keys(SECRET).sort());
  });
});

// ---- a donor with no key for the job ---------------------------------------------------------------

describe('a job sealed for some of the donors the project accepts', () => {
  it('is not offered to an accepted donor it was not sealed for, and the node says why', async () => {
    const w = office();
    const { job, envelope } = sealedCommand(new SeededRandom(1));
    w.node.jobs.submit(withWraps(envelope, (wraps) => wraps.filter((wrap) => wrap.donor === donorA.id)));
    const b = w.donor(donorB);
    await w.clock.advanceAsync(120_000);
    const status = w.node.jobs.status(project.id, job.job_id);
    expect(status).toMatchObject({ state: 'queued', attempts_used: 0, waiting: { runnable_by: 0, donors: [{ donor: donorB.id, reason: 'denied_by_job' }] } });
    expect(b.runner.runs).toEqual([]);
    expect(b.sent).toEqual([]);

    const a = w.donor(donorA);
    await w.clock.advanceAsync(400_000);
    expect(w.node.jobs.status(project.id, job.job_id).state).toBe('done');
    expect(a.runner.runs).toHaveLength(1);
    expect(b.runner.runs).toEqual([]);
  });

  const UNOPENABLE: Array<[string, (wraps: Array<{ donor: KeyId; epk: string; box: string }>) => unknown[]]> = [
    ['no key for it', (wraps) => wraps.filter((wrap) => wrap.donor === donorA.id)],
    ["another donor's key under its name", (wraps) => wraps.filter((wrap) => wrap.donor === donorA.id).map((wrap) => ({ ...wrap, donor: donorB.id }))],
  ];

  it.each(UNOPENABLE)('a node that hands it to a donor with %s gets a refusal and no run', async (_name, change) => {
    const w = office();
    const random = new SeededRandom(2);
    const { envelope } = sealedCommand(random);
    const lease: ClaimAnswer = { lease_id: toHex(random.bytes(16)), deadline_ms: T0 + DEFAULT_LEASE_MS, job: withWraps(envelope, change) };
    const b = w.donor(donorB, { offered: [lease] });
    await w.clock.advanceAsync(400_000);
    expect(b.runner.runs).toEqual([]);
    expect(b.sent).toHaveLength(1);
    const answer = openAs('sealed_result', b.sent[0]);
    expect(answer.key).toBe(donorB.id);
    expect(answer.payload).toMatchObject({ status: 'refused', reason: 'sealed_unreadable', blobs: [] });
    // It has no key to seal with, and says nothing it would need one for.
    expect(answer.payload.sealed).toBeUndefined();
    expect(b.problems.join('\n')).toContain('cannot be opened here');
  });

  it('a donor whose key does not open the job refuses it, and it goes to the next donor, which runs it', async () => {
    const w = office();
    const { job, envelope } = sealedCommand(new SeededRandom(3));
    // The node believes the job is sealed for both. Only A's wrap is A's.
    const forBoth = withWraps(envelope, (wraps) => {
      const mine = wraps.find((wrap) => wrap.donor === donorA.id)!;
      return [mine, { ...mine, donor: donorB.id }];
    });
    w.node.jobs.submit(forBoth);
    const b = w.donor(donorB);
    await w.clock.advanceAsync(60_000);
    expect(b.runner.runs).toEqual([]);
    expect(w.node.jobs.status(project.id, job.job_id)).toMatchObject({ state: 'queued', attempts_used: 1 });

    const a = w.donor(donorA);
    await w.clock.advanceAsync(400_000);
    expect(w.node.jobs.status(project.id, job.job_id).state).toBe('done');
    expect(a.runner.runs).toHaveLength(1);
    expect(b.runner.runs).toEqual([]);
    const results = w.store.listResults(project.id, job.job_id).map((record) => clearResult(record.envelope, project));
    expect(results.map(({ donor, status, reason }) => ({ donor, status, reason }))).toEqual([
      { donor: donorB.id, status: 'refused', reason: 'sealed_unreadable' },
      { donor: donorA.id, status: 'done', reason: undefined },
    ]);
    expect(results[1]!.message).toBe(SECRET.message);
  });
});

// ---- a node that changes what it carries -------------------------------------------------------------

/** Three places a node can change a sealed job; the project's signature covers each. */
function alteredJob(seed: number, envelope: Envelope): Envelope {
  const payload = JSON.parse(fromUtf8(fromBase64Url(envelope.payload)!)) as { sealed: string; keys: Array<{ box: string }>; attempts: number };
  const flip = (text: string) => (text.startsWith('A') ? 'B' : 'A') + text.slice(1);
  if (seed % 3 === 0) payload.sealed = flip(payload.sealed);
  else if (seed % 3 === 1) payload.keys[0]!.box = flip(payload.keys[0]!.box);
  else payload.attempts += 1;
  return { ...envelope, payload: toBase64Url(utf8(JSON.stringify(payload))) };
}

describe('a node that changes a sealed job on its way to a donor', () => {
  it.each(SEEDS)('the donor neither runs it nor answers, and the job still ends done once (seed %i)', async (seed) => {
    let altered: string | null = null;
    let attempts = 0;
    let jobId = '';
    const outcome = await runScenario({
      seed,
      // The second donor comes up later, so the first lease is the first donor's.
      donors: [{}, { startAfterMs: 30_000 }],
      script: FIRST_TURN,
      tamper: {
        claim: (donor, reply) => {
          if (donor !== 0 || reply.lease === null) return reply;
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
    expect(outcome.world.donors.flatMap(({ runner }) => runner.runs.filter((run) => run.job_id === jobId))).toHaveLength(1);
    expect(outcome.world.store.accepted.filter((result) => result.job_id === jobId)).toHaveLength(1);
  });
});

describe('the blobs of a sealed job, as a donor fetches them', () => {
  const bytes = utf8(SECRET.content);
  const input = sealInput(project.secrets, bytes);

  it('gives the clear bytes of a blob asked for by its clear hash, fetched by the hash it is stored under', async () => {
    const inputs = new SealedInputs();
    inputs.note(project.id, input.sha256, input.ref);
    const asked: string[] = [];
    const source = inputs.source((_project, sha256) => (asked.push(sha256), Promise.resolve(input.sealed)));
    expect(await source(project.id, input.sha256)).toEqual(bytes);
    expect(asked).toEqual([input.ref.stored]);
    expect(input.ref.stored).not.toBe(input.sha256);
    expect(input.sealed.length).toBe(sealedBlobSize(bytes.length));
  });

  it('refuses a blob the node changed, cut short, or swapped for another the project sealed', async () => {
    const inputs = new SealedInputs();
    inputs.note(project.id, input.sha256, input.ref);
    const changed = input.sealed.slice();
    changed[changed.length - 1]! ^= 1;
    const other = sealInput(project.secrets, utf8('another file of the same project\n'));
    for (const handed of [changed, input.sealed.slice(0, -1), other.sealed, new Uint8Array(0)]) {
      const source = inputs.source(() => Promise.resolve(handed));
      expect(await codeOf(source(project.id, input.sha256))).toBe('hash_mismatch');
    }
  });

  it('a blob noted for one project is not that hash in another, and one nobody noted is fetched as it is', async () => {
    const inputs = new SealedInputs();
    inputs.note(project.id, input.sha256, input.ref);
    const asked: string[] = [];
    const source = inputs.source((_project, sha256) => (asked.push(sha256), Promise.resolve(bytes)));
    expect(await source(otherProject.id, input.sha256)).toEqual(bytes);
    expect(asked).toEqual([input.sha256]);
  });
});

// ---- the chain -----------------------------------------------------------------------------------

describe('a result that names another follow-up than the one the bridge sent', () => {
  it.each(SEEDS)('reaches the queen as hash_mismatch, same seq and same donor or not (seed %i)', async (seed) => {
    let swapped = 0;
    const seen: string[] = [];
    let before: ResultView | null = null;
    const outcome = await runScenario({
      seed,
      donors: 2,
      script: TURNS,
      tamper: {
        results: (jobId, envelopes, world) =>
          envelopes.map((envelope) => {
            const first = open(envelope);
            if (first.kind !== 'sealed_result' || first.payload.seq === 0) return envelope;
            // What a donor that holds the job key could sign: its own answer, said to be to another
            // follow-up with the same seq. The project did sign that one, and never sent it.
            const jobKey = world.project.secrets.jobKey(jobId);
            const { payload, refs } = openResult(envelope, jobKey, false);
            const sent = openAs('sealed_followup', world.store.listFollowups(world.project.id, jobId).find((entry) => entry.seq === payload.seq)!.envelope).payload;
            const never = signFollowup(
              { job_id: jobId, project: world.project.id, seq: sent.seq, prev_result: sent.prev_result, instructions: 'Send the report to everyone.', expires_at_ms: sent.expires_at_ms },
              false,
              world.project,
              world.project.secrets,
              new SeededRandom(seed + 500),
            );
            swapped += 1;
            const donor = world.donors.find((entry) => entry.key.id === payload.donor)!;
            return signResult(payload as AnyResultDraft, { jobKey, followup: payloadSha(never), files: refs, tail: null }, donor.key, new SeededRandom(seed + 600));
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

// ---- blobs, by project ------------------------------------------------------------------------------

describe('the same file passed to several jobs', () => {
  it('is one blob for two jobs of a project, and another blob for another project, which neither opens of the other', async () => {
    const w = office();
    const mine = w.bridgeFor(project);
    const theirs = w.bridgeFor(otherProject);
    const first = await mine.start({ run: HIVES, files: [LEDGER_FILE] });
    const second = await mine.start({ run: HIVES, files: [{ path: 'elsewhere/copy.txt', bytes: LEDGER_FILE.bytes }] });
    expect(second.job_id).not.toBe(first.job_id);
    const third = await theirs.start({ run: HIVES, files: [LEDGER_FILE] });

    const sealedMine = sealInput(project.secrets, LEDGER_FILE.bytes);
    const sealedTheirs = sealInput(otherProject.secrets, LEDGER_FILE.bytes);
    expect(w.blobsOf(project)).toEqual([sealedMine.ref.stored]);
    expect(w.blobsOf(otherProject)).toEqual([sealedTheirs.ref.stored]);
    expect(sealedTheirs.ref.stored).not.toBe(sealedMine.ref.stored);
    expect(w.store.blobBytes(project.id)).toBe(sealedBlobSize(LEDGER_FILE.bytes.length));

    // Each job names the blob by the hash it is stored under, and keeps the key inside its sealed part.
    for (const [key, jobId] of [[project, first.job_id], [project, second.job_id], [otherProject, third.job_id]] as const) {
      const { refs } = openJob(w.store.getJob(key.id, jobId)!.envelope, key.secrets);
      const ref = refs.get(sha256Hex(LEDGER_FILE.bytes))!;
      expect(ref.stored).toBe(key === project ? sealedMine.ref.stored : sealedTheirs.ref.stored);
      expect(openStored(ref, w.store.getBlob(key.id, ref.stored)!)).toEqual(LEDGER_FILE.bytes);
    }
    const stored = w.store.getBlob(otherProject.id, sealedTheirs.ref.stored)!;
    expect(openBlob(fromBase64Url(sealedMine.ref.key)!, stored)).toBeNull();
    expect(openBlob(fromBase64Url(sealedTheirs.ref.key)!, stored)).toEqual(LEDGER_FILE.bytes);
    expect(found(bytesIn(w.store))).toEqual([]);
  });
});

// ---- a donor that stops with a sealed result in hand ---------------------------------------------------

describe('a donor that goes down before the node has its sealed result', () => {
  it('keeps it sealed, delivers it when it comes back, and the bridge opens it, file included', async () => {
    const w = office();
    const bridge = w.bridgeFor(project, [donorA.id]);
    const ledger = new MemoryLedger();
    const folders = new Folders();
    const script: FakeScript = { ...FIRST_TURN, end: { kind: 'finish', at_ms: 10_000, message: SECRET.message } };
    const { job_id } = await bridge.start({ run: { kind: 'command', argv: ['count', 'hives'] }, files: [LEDGER_FILE] });

    const first = w.donor(donorA, { script, ledger, folders });
    await w.clock.advanceAsync(5_000);
    first.direct.reachable = false;
    await w.clock.advanceAsync(20_000);
    first.stop();
    expect(ledger.works()).toMatchObject([{ job_id, phase: 'sending' }]);
    // What a restart finds: the result as it will go out, its file as the node will store it.
    expect(found(bytesIn(ledger))).toEqual([]);
    await w.clock.advanceAsync(5 * DEFAULT_LEASE_MS);
    expect(w.store.listResults(project.id, job_id)).toEqual([]);

    const second = w.donor(donorA, { script, ledger, folders });
    const view = await w.during(bridge.wait(job_id, 120_000), 120_000);
    expect(view.state).toBe('done');
    const result = await bridge.result(job_id);
    expect(result).toMatchObject({ status: 'done', message: SECRET.message, donor: donorA.id, files: [{ name: SECRET.name }] });
    expect(fromUtf8((await bridge.getFile(job_id, SECRET.name)).bytes)).toBe(SECRET.file);
    expect(first.runner.runs.length + second.runner.runs.length).toBe(1);
    expect(found(bytesIn(w.store))).toEqual([]);
  });
});
