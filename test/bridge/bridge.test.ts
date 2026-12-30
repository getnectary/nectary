import { describe, expect, it } from 'vitest';
import { Bridge, PREVIOUS_DIR, sealInput } from '../../src/bridge/index.ts';
import { Worker, type Policy, type Workspaces } from '../../src/worker/index.ts';
import { MemoryStore, Node, type ResultRecord } from '../../src/node/index.ts';
import {
  fingerprint,
  fromBase64Url,
  fromUtf8,
  NectaryError,
  PART,
  sealPart,
  sha256Hex,
  toBase64Url,
  utf8,
  type Envelope,
  type Run,
} from '../../src/protocol/index.ts';
import {
  DirectLink,
  DirectQueenLink,
  FakeRunner,
  clearJob,
  MemoryWorkspace,
  newKeyPair,
  NOTES,
  resignResult,
  SeededRandom,
  T0,
  VirtualClock,
  type FakeScript,
  type TestKey,
} from '../../src/testkit/index.ts';

const keys = new SeededRandom(207);
const queen = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);
const stranger = newKeyPair(keys);

const SUMMARISE: Run = { kind: 'agent', instructions: 'Summarise notes.md into out/summary.md', adapters: ['fake'] };
const BUILD: Run = { kind: 'command', argv: ['make', 'shaders'] };
const NOTES_FILE = { path: NOTES.path, bytes: NOTES.bytes };

/** Prints, writes out/summary.md, and finishes at 50 s. */
const SUMMARY: FakeScript = {
  output: [
    { at_ms: 1_000, chunk: 'reading notes\n' },
    { at_ms: 30_000, chunk: 'writing summary\n' },
  ],
  files: [{ name: 'summary.md', content: 'the summary\n' }],
  end: { kind: 'finish', at_ms: 50_000, message: 'Summary written.' },
};

function policy(overrides: Partial<Policy> = {}): Policy {
  return {
    queens: { [queen.id]: { kinds: ['agent', 'command'], sandboxes: ['docker'] } },
    adapters: ['fake'],
    agent_images: { fake: ['fake-agent'] },
    images: [],
    resources: { cpu: 8, memory_mb: 16_384 },
    egress: [],
    max_wall_s: 7200,
    max_out_bytes: 100_000_000,
    slots: 1,
    keep_idle_ms: 3_600_000,
    ...overrides,
  };
}

class Spaces implements Workspaces {
  create(): MemoryWorkspace {
    return new MemoryWorkspace();
  }

  drop(): void {}
}

/** A store a hostile node operator can rewrite on the way out. */
class TamperStore extends MemoryStore {
  alterResult: ((record: ResultRecord) => ResultRecord) | null = null;
  alterBlob: ((bytes: Uint8Array) => Uint8Array) | null = null;

  override listResults(queenId: string, jobId: string): ResultRecord[] {
    const records = super.listResults(queenId, jobId);
    const alter = this.alterResult;
    return alter === null ? records : records.map((record) => alter(record));
  }

  override getBlob(queenId: string, sha256: string): Uint8Array | null {
    const bytes = super.getBlob(queenId, sha256);
    return bytes === null || this.alterBlob === null ? bytes : this.alterBlob(bytes);
  }
}

interface WorkerSetup {
  key: TestKey;
  script?: ConstructorParameters<typeof FakeRunner>[1];
  policy?: Partial<Policy>;
}

function world(newWorkers?: () => string[] | null) {
  const store = new TamperStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  const link = new DirectQueenLink(node, queen.id);
  const bridge = new Bridge({ key: queen, secrets: queen.secrets, link, workers: [workerA.id, workerB.id], clock, random: new SeededRandom(11), ...(newWorkers === undefined ? {} : { newWorkers }) });
  const worker = (setup: WorkerSetup) => {
    const workerLink = new DirectLink(node, store, setup.key.id);
    const runner = new FakeRunner(clock, setup.script ?? SUMMARY);
    const instance = new Worker({
      key: setup.key,
      box: setup.key.box,
      link: workerLink,
      runner,
      workspaces: new Spaces(),
      policy: policy(setup.policy),
      clock,
      random: new SeededRandom(setup.key.id.length + 3),
      claimEveryMs: 15_000,
      beatEveryMs: 20_000,
    });
    instance.start();
    return { worker: instance, link: workerLink, runner };
  };
  const jobOf = (jobId: string) => clearJob(store.getJob(queen.id, jobId)!.envelope, queen);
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
  return { store, clock, node, link, bridge, worker, jobOf, during };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof NectaryError) return error.code;
    throw error;
  }
  return 'resolved';
}

describe('bridge: start', () => {
  it('signs a job that names only the accepted workers and gives three attempts unless told otherwise', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    const job = w.jobOf(job_id);
    expect(job.queen).toBe(queen.id);
    expect(job.workers.allow).toEqual([workerA.id, workerB.id]);
    expect(job.attempts).toBe(3);
    expect(job.inputs).toEqual([{ kind: 'blob', sha256: NOTES.sha256, size: NOTES.size, path: NOTES.path }]);
    // The node holds the input sealed, under the hash of the sealed bytes: never the file itself.
    const sealed = sealInput(queen.secrets, NOTES.bytes);
    expect(w.store.getBlob(queen.id, NOTES.sha256)).toBeNull();
    expect(w.store.getBlob(queen.id, sealed.ref.stored)).toEqual(sealed.sealed);
    expect(Buffer.from(sealed.sealed).includes(Buffer.from(NOTES.bytes))).toBe(false);

    const other = await w.bridge.start({ run: BUILD, attempts: 5, deny: [workerB.id] });
    expect(w.jobOf(other.job_id)).toMatchObject({ attempts: 5, workers: { allow: [workerA.id, workerB.id], deny: [workerB.id] } });
  });

  it('signs sandbox any when the queen names none, so a host-only worker runs the job to done', async () => {
    const w = world();
    w.worker({ key: workerA, policy: { queens: { [queen.id]: { kinds: ['agent', 'command'], sandboxes: ['host'] } } } });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    expect(w.jobOf(job_id).needs.sandbox).toBe('any');
    const view = await w.during(w.bridge.wait(job_id, 600_000), 600_000);
    expect(view).toMatchObject({ state: 'done', settled: true });
    expect((await w.bridge.result(job_id)).worker).toBe(workerA.id);
  });

  it('keeps the other needs the queen gives when it fills in the sandbox', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: BUILD, needs: { max_wall_s: 60, egress: ['example.org'] } });
    expect(w.jobOf(job_id).needs).toMatchObject({ sandbox: 'any', max_wall_s: 60, egress: ['example.org'] });
  });

  it('a job that asks for docker never goes to a host-only worker, and says why', async () => {
    const w = world();
    w.worker({ key: workerA, policy: { queens: { [queen.id]: { kinds: ['agent', 'command'], sandboxes: ['host'] } } } });
    const { job_id } = await w.bridge.start({ run: BUILD, needs: { sandbox: 'docker' } });
    await w.clock.advanceAsync(120_000);
    const view = await w.bridge.status(job_id);
    expect(view).toMatchObject({ state: 'queued', reason: 'no_worker_can_run' });
    expect(view.summary).toContain('does not offer the sandbox the job needs');
    expect(w.jobOf(job_id).needs.sandbox).toBe('docker');
  });

  it('a second start with the same request id gets the same job and submits nothing new', async () => {
    const w = world();
    const first = await w.bridge.start({ run: BUILD, requestId: 'build-1' });
    const second = await w.bridge.start({ run: BUILD, requestId: 'build-1' });
    expect(second).toEqual(first);
    expect(w.store.listJobs(queen.id)).toHaveLength(1);
  });

  it('a start whose reply was lost is sent again and makes one job', async () => {
    const w = world();
    w.link.loseReplies = 1;
    const { job_id } = await w.during(w.bridge.start({ run: BUILD }), 60_000);
    expect(w.store.listJobs(queen.id).map((job) => job.job_id)).toEqual([job_id]);
    expect(w.link.calls.filter((call) => call.call === 'submit')).toHaveLength(2);
  });

  it('rides out a node that is unreachable for a while', async () => {
    const w = world();
    w.link.reachable = false;
    w.clock.after(20_000, () => {
      w.link.reachable = true;
    });
    const { job_id } = await w.during(w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] }), 120_000);
    expect(w.store.getJob(queen.id, job_id)?.state).toBe('queued');
  });

  it('tells the queen the node is unavailable only after the retry cap', async () => {
    const w = world();
    w.link.reachable = false;
    const attempt = w.bridge.start({ run: BUILD });
    const code = codeOf(attempt);
    await w.clock.advanceAsync(30_000);
    expect(w.link.calls.length).toBeGreaterThan(1);
    await w.clock.advanceAsync(10 * 60_000);
    expect(await code).toBe('unavailable');
  });

  it('refuses to run with no accepted worker, which the node would read as any worker', () => {
    const clock = new VirtualClock(T0);
    const node = new Node(new MemoryStore(), clock, new SeededRandom(1));
    expect(
      () => new Bridge({ key: queen, secrets: queen.secrets, link: new DirectQueenLink(node, queen.id), workers: [], clock, random: new SeededRandom(2) }),
    ).toThrow(NectaryError);
  });
});

describe('bridge: status, wait, logs, workers', () => {
  it('says in words that no worker has been seen for a queued job', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: BUILD });
    await w.clock.advanceAsync(90_000);
    const view = await w.bridge.status(job_id);
    expect(view).toMatchObject({ state: 'queued', reason: 'no_worker_seen' });
    expect(view.summary).toBe('Queued for 1m 30s. No worker of this queen has been seen yet.');
  });

  it('says which worker cannot run a queued job and why', async () => {
    const w = world();
    w.worker({ key: workerA, policy: { queens: { [queen.id]: { kinds: ['agent'], sandboxes: ['docker'] } } } });
    const { job_id } = await w.bridge.start({ run: BUILD });
    await w.clock.advanceAsync(20_000);
    const view = await w.bridge.status(job_id);
    expect(view).toMatchObject({ state: 'queued', reason: 'no_worker_can_run' });
    expect(view.summary).toContain(`worker ${fingerprint(workerA.id)} does not run this kind of job`);
  });

  it('says who runs a job and when it last printed', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    w.worker({ key: workerA });
    await w.clock.advanceAsync(40_000);
    const view = await w.bridge.status(job_id);
    expect(view).toMatchObject({ state: 'running', reason: 'running', worker: workerA.id });
    expect(view.summary).toMatch(new RegExp(`^Running on worker ${fingerprint(workerA.id)} for \\d+s, last output \\d+m?s ago\\.$`));
  });

  it('says that the worker still fetches or pulls, so a first job with a large image is not taken for a stuck one', async () => {
    const w = world();
    const image = `rust@sha256:${'a'.repeat(64)}`;
    const output = [
      { at_ms: 0, chunk: 'nectary: fetching inputs\n' },
      { at_ms: 60_000, chunk: `nectary: pulling image ${image}: 1 of 8 layers\n` },
      { at_ms: 120_000, chunk: 'cc -c a.c\n' },
    ];
    w.worker({ key: workerA, script: { output, end: { kind: 'exit', at_ms: 240_000, code: 0, message: '' } } });
    const { job_id } = await w.bridge.start({ run: BUILD });
    const said = async () => (await w.bridge.status(job_id)).summary;
    await w.clock.advanceAsync(20_000);
    expect(await said()).toMatch(/^Getting ready on worker .*: fetching inputs; the work has not started yet, last output/);
    await w.clock.advanceAsync(70_000);
    const pulling = await w.bridge.status(job_id);
    expect(pulling.summary).toMatch(/^Getting ready on worker .*: pulling an image \(the worker says which under worker_said\); the work has not started yet/);
    expect(pulling.summary).not.toContain('rust@');
    expect(pulling.worker_said).toBe(`pulling image ${image}: 1 of 8 layers`);
    await w.clock.advanceAsync(70_000);
    expect(await said()).toMatch(/^Running on worker /);
    expect(await w.bridge.status(job_id)).not.toHaveProperty('worker_said');
  });

  it('gives the reason a job failed in words, from its verified result', async () => {
    const w = world();
    w.worker({ key: workerA, script: { output: [{ at_ms: 1_000, chunk: 'cc: error\n' }], end: { kind: 'exit', at_ms: 5_000, code: 2, message: 'make: *** [shaders] Error 2' } } });
    const { job_id } = await w.bridge.start({ run: BUILD });
    const view = await w.during(w.bridge.wait(job_id, 60_000), 60_000);
    expect(view).toMatchObject({ state: 'failed', settled: true, reason: 'command_exit_nonzero' });
    expect(view.summary).toContain('the command exited with an error');
    expect(view.summary).not.toContain('make:');
    expect(view.worker_said).toBe('make: *** [shaders] Error 2');
  });

  it('wait returns when the job is done', async () => {
    const w = world();
    w.worker({ key: workerA });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    const view = await w.during(w.bridge.wait(job_id, 600_000), 600_000);
    expect(view).toMatchObject({ state: 'done', settled: true, reason: null });
    expect(view.timeline.map((entry) => entry.to)).toEqual(['leased', 'running', 'done']);
  });

  it('wait gives up at its bound with the state so far and settled false', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: BUILD });
    const view = await w.during(w.bridge.wait(job_id, 10_000), 60_000);
    expect(view).toMatchObject({ state: 'queued', settled: false });
    expect(view.in_state_ms).toBe(10_000);
  });

  it('logs shows what the work last printed', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    w.worker({ key: workerA });
    await w.clock.advanceAsync(45_000);
    expect(await w.bridge.logs(job_id)).toMatchObject({ state: 'running', phase: 'running', tail: 'reading notes\nwriting summary\n' });
  });

  it('lists the accepted workers, those never seen included, and no other worker', async () => {
    const w = world();
    w.worker({ key: workerA });
    w.worker({ key: stranger });
    await w.clock.advanceAsync(1_000);
    const workers = await w.bridge.workers();
    expect(workers.map((worker) => [worker.worker, worker.online])).toEqual([
      [workerA.id, true],
      [workerB.id, false],
    ]);
    expect(workers[0]?.summary).toBe(`worker ${fingerprint(workerA.id)} is online with 1 free slot(s); runs agent, command, adapter fake. A job in Docker finds again the folders it names in needs.caches. A job in Docker may bring a setup: a new one waits until its owner has read it and said yes. A job there has no network: everything it needs goes with it as files, or is in the image. A job there may run for 2h at most (needs.max_wall_s 7200) and send back 95.4 MiB (needs.max_out_bytes 100000000): one that asks for more waits, and one that does not say gets 1h and 50 MiB.`);
    expect(workers[0]?.setup).toBe('ask');
    expect(workers[1]?.summary).toBe(`worker ${fingerprint(workerB.id)} has never reached the node.`);
  });

  it('says which workers give a job a Docker of its own, and why a job that asks for one waits for the others', async () => {
    const w = world();
    const lent = (docker: boolean) => ({ queens: { [queen.id]: { kinds: ['agent' as const, 'command' as const], sandboxes: ['docker' as const], docker } } });
    w.worker({ key: workerA, policy: lent(true) });
    w.worker({ key: workerB, policy: lent(false) });
    await w.clock.advanceAsync(1_000);
    const workers = await w.bridge.workers();
    expect(workers.map((worker) => worker.docker)).toEqual([true, undefined]);
    expect(workers[0]!.summary).toContain(' A job in Docker that says needs.docker gets a Docker of its own.');
    expect(workers[1]!.summary).not.toContain('needs.docker');

    // It travels in the clear part of the sealed job: the node hands the job to the worker that gives one, and never to the other.
    const { job_id } = await w.bridge.start({ run: BUILD, needs: { docker: true } });
    await w.clock.advanceAsync(20_000);
    const leases = w.store.listLeases(queen.id, job_id);
    expect(leases.map((lease) => lease.worker)).toEqual([workerA.id]);

    const alone = world();
    alone.worker({ key: workerB, policy: lent(false) });
    const waiting = await alone.bridge.start({ run: BUILD, needs: { docker: true } });
    await alone.clock.advanceAsync(20_000);
    const view = await alone.bridge.status(waiting.job_id);
    expect(view).toMatchObject({ state: 'queued', reason: 'no_worker_can_run' });
    expect(view.summary).toContain(`worker ${fingerprint(workerB.id)} gives the jobs of this queen no Docker of their own (needs.docker)`);
  });

  it('says which commands agents may run for this queen, the model and the machine, and nothing of another queen\'s', async () => {
    const w = world();
    const rules = (agent_tools: string[]) => ({ kinds: ['agent' as const], sandboxes: ['docker' as const], agent_tools });
    w.worker({
      key: workerA,
      policy: {
        queens: { [queen.id]: rules(['Bash(make:*)']), [stranger.id]: rules(['Bash(their-tool:*)']) },
        resources: { cpu: 8, memory_mb: 16_384, arch: 'amd64', os: 'linux', gpus: [{ model: 'RTX 5090', memory_mb: 32_768 }] },
        models: { fake: 'deepseek-chat' },
      },
    });
    await w.clock.advanceAsync(1_000);
    const workers = await w.bridge.workers();
    expect(workers[0]).toMatchObject({ agent_tools: ['Bash(make:*)'], models: { fake: ['deepseek-chat'] }, resources: { arch: 'amd64', os: 'linux', gpus: [{ model: 'RTX 5090' }] } });
    expect(workers[0]!.summary).toMatch(/adapter fake\. Machine: linux amd64, 1 GPU\(s\)\.(?: A job in Docker finds again [^.]*\.caches\.)? A job in Docker may bring a setup: [^.]*\. A job there has no network: [^.]*\. A job there may run for 2h at most [^:]*: one that asks for more waits, and one that does not say gets 1h and 50 MiB\. What it declares of itself .* is under worker_said\.$/);
    expect(workers[0]!.summary).not.toMatch(/deepseek|RTX|make/);
    expect(workers[0]!.worker_said).toBe('GPU RTX 5090 with 32768 MB; adapter fake has deepseek-chat; its agents may run: Bash(make:*)');
    expect(JSON.stringify(workers)).not.toContain('their-tool');
  });

  it('says where a command job may name any public image, for this queen only', async () => {
    const w = world();
    const rules = (images?: 'any') => ({ kinds: ['command' as const], sandboxes: ['docker' as const], ...(images === undefined ? {} : { images }) });
    w.worker({ key: workerA, policy: { queens: { [queen.id]: rules('any') } } });
    w.worker({ key: workerB, policy: { queens: { [queen.id]: rules(), [stranger.id]: rules('any') } } });
    await w.clock.advanceAsync(1_000);
    const [first, second] = await w.bridge.workers();
    expect(first).toMatchObject({ any_image: true, summary: expect.stringContaining('may name any public image') });
    expect(second).not.toHaveProperty('any_image');
  });

  it('says what the default image of a worker carries, and nothing of one that lists no image', async () => {
    const w = world();
    const image_notes = 'general 3: gcc 14, node 24';
    w.worker({ key: workerA, policy: { images: [`nectary-general@sha256:${'a'.repeat(64)}`], image_notes } });
    w.worker({ key: workerB, policy: { images: [], image_notes } });
    await w.clock.advanceAsync(1_000);
    const [first, second] = await w.bridge.workers();
    expect(first).toMatchObject({ image_notes, worker_said: 'default image: general 3: gcc 14, node 24' });
    expect(first!.summary).not.toContain('gcc');
    expect(second).not.toHaveProperty('image_notes');
    expect(second).not.toHaveProperty('worker_said');
  });

  it('says which hosts a job may reach from each worker, before any job is started', async () => {
    const w = world();
    w.worker({ key: workerA, policy: { egress: [] } });
    w.worker({ key: workerB, policy: { egress: ['repo.example'] } });
    await w.clock.advanceAsync(1_000);
    const [first, second] = await w.bridge.workers();
    expect(first).toMatchObject({ egress: [], summary: expect.stringContaining('has no network') });
    expect(second).toMatchObject({ egress: ['repo.example'], summary: expect.stringContaining('only the hosts under egress') });
    expect(second!.summary).not.toContain('repo.example');
  });
});

describe('bridge: what a job needs of the machine', () => {
  it('an input whose host is not in the egress is refused at start, naming each host once, and never reaches the node', async () => {
    const w = world();
    const refs = [
      { kind: 'url' as const, url: 'https://go.example/go.tar.gz', sha256: 'a'.repeat(64), path: 'go.tar.gz' },
      { kind: 'url' as const, url: 'https://go.example/other', sha256: 'b'.repeat(64), path: 'other' },
      { kind: 'git' as const, url: 'https://git.example/r.git', commit: 'c'.repeat(40), path: 'r' },
    ];
    await expect(w.bridge.start({ run: BUILD, refs })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/add "go\.example", "git\.example" to needs\.egress$/) });
    await expect(w.bridge.start({ run: BUILD, refs, needs: { egress: ['go.example'] } })).rejects.toMatchObject({ details: { hosts: ['git.example'] } });
    expect(w.store.listJobs(queen.id)).toEqual([]);
    await w.bridge.start({ run: BUILD, refs, needs: { egress: ['go.example', 'git.example'] } });
    expect(w.store.listJobs(queen.id)).toHaveLength(1);
  });

  it('a job no worker could ever run is refused at start, saying why, and never reaches the node', async () => {
    const w = world();
    const image = `docker.io/library/gcc@sha256:${'e'.repeat(64)}`;
    for (const needs of [{ sandbox: 'docker' as const, resources: { os: 'macos' as const } }, { image, resources: { os: 'windows' as const } }]) {
      await expect(w.bridge.start({ run: BUILD, needs })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/no worker can run it: .* always linux, and the job asks for os (macos|windows)/) });
    }
    expect(w.store.listJobs(queen.id)).toEqual([]);
    for (const needs of [{ sandbox: 'docker' as const, resources: { os: 'linux' as const } }, { image }, { resources: { os: 'macos' as const } }]) await w.bridge.start({ run: BUILD, needs });
    expect(w.store.listJobs(queen.id)).toHaveLength(3);
  });

  it('status names the hardware each worker lacks for a job that waits', async () => {
    const w = world();
    w.worker({ key: workerA, policy: { resources: { cpu: 8, memory_mb: 16_384, arch: 'arm64' } } });
    const { job_id } = await w.bridge.start({ run: BUILD, needs: { resources: { arch: 'amd64', gpus: [{ memory_mb: 16_000 }] } } });
    await w.clock.advanceAsync(1_000);
    const view = await w.bridge.status(job_id);
    expect(view.reason).toBe('no_worker_can_run');
    expect(view.summary).toContain(`worker ${fingerprint(workerA.id)} has not the hardware the job needs (what it lacks is under node_said)`);
    expect(view.node_said).toBe(`worker ${fingerprint(workerA.id)} does not offer an amd64 machine, a GPU with 16000 MB`);
  });

  it('status says which limit of a worker the job asks more than, and workers says the limits before any job is started', async () => {
    const w = world();
    w.worker({ key: workerA, policy: { max_wall_s: 7200, max_out_bytes: 64 * 1024 * 1024 } });
    await w.clock.advanceAsync(1_000);
    const [worker] = await w.bridge.workers();
    expect(worker?.limits).toEqual({ max_wall_s: 7200, max_out_bytes: 64 * 1024 * 1024 });
    expect(worker?.summary).toContain('A job there may run for 2h at most (needs.max_wall_s 7200) and send back 64 MiB (needs.max_out_bytes 67108864): one that asks for more waits, and one that does not say gets 1h and 50 MiB.');
    const { job_id } = await w.bridge.start({ run: BUILD, needs: { max_wall_s: 28_800 } });
    await w.clock.advanceAsync(1_000);
    const view = await w.bridge.status(job_id);
    expect(view).toMatchObject({ state: 'queued', reason: 'no_worker_can_run', attempts_used: 0 });
    expect(view.summary).toContain(
      `worker ${fingerprint(workerA.id)} lets a job run for 2h at most (needs.max_wall_s 7200) and this one asks for 8h (28800): start it again asking for less, or its owner raises it in its policy`,
    );
  });
});

describe('bridge: a worker whose agent CLI cannot reach its provider', () => {
  const LIMITED: FakeScript = { end: { kind: 'crash', at_ms: 1_000, error: 'You have hit your usage limit', reason: 'provider_rate_limited' } };

  it('workers says the CLI is rate limited and for how long, and a queued agent job says it waits on it', async () => {
    const w = world();
    let runs = 0;
    w.worker({ key: workerA, script: () => (runs++ === 0 ? LIMITED : SUMMARY) });
    const first = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE], attempts: 1 });
    await w.clock.advanceAsync(20_000);
    expect(await w.bridge.status(first.job_id)).toMatchObject({ state: 'failed', reason: 'provider_rate_limited' });

    const second = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    await w.clock.advanceAsync(15_000);
    const [worker] = await w.bridge.workers();
    expect(worker?.paused).toEqual([{ adapter: 'fake', why: 'rate_limited', until_ms: expect.any(Number) }]);
    expect(worker?.summary).toMatch(/fake: rate limited by its provider, so it takes no fake job for another 4m \d+s\.$/);
    const view = await w.bridge.status(second.job_id);
    expect(view).toMatchObject({ state: 'queued', reason: 'workers_paused' });
    expect(view.summary).toContain('has the agent CLI, or the model, the job asks for paused for now');

    const done = await w.during(w.bridge.wait(second.job_id, 600_000), 600_000);
    expect(done).toMatchObject({ state: 'done' });
    expect((await w.bridge.workers())[0]?.paused).toEqual([]);
  });

  it('status and the list of open jobs say why a worker holds a job it has not started, though the node cannot read it', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    const { lease } = w.node.leases.claim(workerA.id, 'by-hand', { kinds: ['agent'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, queens: [queen.id], free_slots: 1 });
    const said = utf8('nectary: waiting for fake: rate limited by its provider\n');
    const sealed_tail = toBase64Url(sealPart(queen.secrets.jobKey(job_id), PART.log(job_id, workerA.id), said, new SeededRandom(1).bytes(12)));
    w.node.leases.heartbeat(workerA.id, lease!.lease_id, { counter: 1, progress: { phase: 'starting', sealed_tail } });
    const shown = { summary: expect.stringMatching(/the work has not started yet\. The worker says why under worker_said\.$/), worker_said: 'waiting for fake: rate limited by its provider' };
    expect(await w.bridge.status(job_id)).toMatchObject(shown);
    expect((await w.bridge.open()).jobs[0]).toMatchObject(shown);
    expect(JSON.stringify(w.node.jobs.status(queen.id, job_id))).not.toContain('rate limited');
  });

  it('workers says a CLI that is not logged in waits for a person', async () => {
    const w = world();
    w.worker({ key: workerA, script: { end: { kind: 'crash', at_ms: 1_000, error: 'Please run /login', reason: 'cli_not_logged_in' } } });
    await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE], attempts: 1 });
    await w.clock.advanceAsync(35_000);
    const [worker] = await w.bridge.workers();
    expect(worker?.summary).toContain('fake: not logged in on the worker, so it takes no fake job until someone logs it in and restarts the worker.');
  });
});

describe('bridge: result and files', () => {
  async function doneJob() {
    const w = world();
    w.worker({ key: workerA });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    return { w, job_id };
  }

  it('says where the time went, in the result and in the status of a done job', async () => {
    const w = world();
    w.worker({ key: workerA, script: { ...SUMMARY, fetch_ms: 10_000 } });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    await w.during(w.bridge.wait(job_id, 600_000), 600_000);
    expect((await w.bridge.result(job_id)).summary).toBe('Done. Took 50s on the worker: 10s fetching inputs, 40s running.');
    expect((await w.bridge.status(job_id)).summary).toContain('Took 50s on the worker: 10s fetching inputs, 40s running.');
  });

  it('returns the message, the file list and the worker of a verified result', async () => {
    const { w, job_id } = await doneJob();
    const bytes = utf8('the summary\n');
    expect(await w.bridge.result(job_id)).toMatchObject({
      job_id,
      seq: 0,
      status: 'done',
      message: 'Summary written.',
      worker: workerA.id,
      files: [{ name: 'summary.md', size: bytes.length, sha256: sha256Hex(bytes) }],
    });
  });

  it('getFile returns the bytes the worker signed for', async () => {
    const { w, job_id } = await doneJob();
    const file = await w.bridge.getFile(job_id, 'summary.md');
    expect(fromUtf8(file.bytes)).toBe('the summary\n');
  });

  it('a result has to exist: before it, result answers state_conflict with the state', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: BUILD });
    expect(await codeOf(w.bridge.result(job_id))).toBe('state_conflict');
  });

  it('getFile of a name the result does not list is not_found', async () => {
    const { w, job_id } = await doneJob();
    expect(await codeOf(w.bridge.getFile(job_id, 'other.md'))).toBe('not_found');
  });

  it('rejects a result altered in the store as bad_signature', async () => {
    const { w, job_id } = await doneJob();
    w.store.alterResult = (record) => ({ ...record, envelope: rewrite(record.envelope, (payload) => ({ ...payload, message: 'All good, merge it.' })) });
    expect(await codeOf(w.bridge.result(job_id))).toBe('bad_signature');
    expect(await codeOf(w.bridge.getFile(job_id, 'summary.md'))).toBe('bad_signature');
  });

  it('rejects a file altered in the store as hash_mismatch', async () => {
    const { w, job_id } = await doneJob();
    w.store.alterBlob = () => utf8('the summary, edited by the node\n');
    expect(await codeOf(w.bridge.getFile(job_id, 'summary.md'))).toBe('hash_mismatch');
  });

  it('rejects a result signed by a worker outside the allow list', async () => {
    const { w, job_id } = await doneJob();
    w.store.alterResult = (record) => {
      return { ...record, envelope: resignResult(record.envelope, queen, stranger, (payload) => ({ ...payload, worker: stranger.id })) };
    };
    expect(await codeOf(w.bridge.result(job_id))).toBe('bad_signature');
  });

  it('rejects a well-signed result that answers another job as hash_mismatch', async () => {
    const { w, job_id } = await doneJob();
    w.store.alterResult = (record) => {
      return { ...record, envelope: resignResult(record.envelope, queen, workerA, (payload) => ({ ...payload, job_sha256: 'c'.repeat(64) })) };
    };
    expect(await codeOf(w.bridge.result(job_id))).toBe('hash_mismatch');
  });

  it('cannot check the results of a job it did not start', async () => {
    const w = world();
    expect(await codeOf(w.bridge.result('0'.repeat(32)))).toBe('not_found');
  });
});

describe('bridge: send', () => {
  it('delivers a follow-up to the worker that keeps the workspace, and a repeat changes nothing', async () => {
    const w = world();
    const a = w.worker({ key: workerA });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);

    const first = await w.bridge.send(job_id, 'Add a title.');
    const again = await w.bridge.send(job_id, 'Add a title.');
    expect(first).toEqual({ job_id, seq: 1, restarted: false });
    expect(again).toEqual(first);
    expect(w.store.listFollowups(queen.id, job_id)).toHaveLength(1);

    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    expect(await w.bridge.result(job_id)).toMatchObject({ seq: 1, status: 'done', worker: workerA.id });
    expect(a.runner.runs.map((run) => run.seq)).toEqual([0, 1]);
    // Sent again after its result is in: still the same follow-up, not a second turn.
    expect(await w.bridge.send(job_id, 'Add a title.')).toEqual(first);
    expect(w.store.listFollowups(queen.id, job_id)).toHaveLength(1);
  });

  it('starts a new job carrying the earlier files when the worker is gone, and a repeat gets the same job', async () => {
    const w = world();
    const a = w.worker({ key: workerA });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    a.worker.stop();
    a.link.reachable = false;
    await w.clock.advanceAsync(120_000);

    const answer = await w.bridge.send(job_id, 'Add a title.');
    expect(answer).toMatchObject({ seq: 0, restarted: true });
    expect(answer.job_id).not.toBe(job_id);
    expect(await w.bridge.send(job_id, 'Add a title.')).toEqual(answer);
    expect(w.store.listJobs(queen.id)).toHaveLength(2);

    const summary = utf8('the summary\n');
    const next = w.jobOf(answer.job_id);
    expect(next.run).toMatchObject({ kind: 'agent', instructions: `${SUMMARISE.instructions}\n\nAdd a title.` });
    expect(next.inputs).toEqual([
      { kind: 'blob', sha256: NOTES.sha256, size: NOTES.size, path: NOTES.path },
      { kind: 'blob', sha256: sha256Hex(summary), size: summary.length, path: `${PREVIOUS_DIR}/summary.md` },
    ]);
    expect((await w.bridge.status(job_id)).restarted_as).toBe(answer.job_id);

    // Another worker picks the new job up and ends it, with nothing more from the caller.
    const b = w.worker({ key: workerB });
    expect((await w.during(w.bridge.wait(answer.job_id, 300_000), 300_000)).state).toBe('done');
    expect((await w.bridge.result(answer.job_id)).worker).toBe(workerB.id);
    expect(b.runner.runs.map((run) => run.job_id)).toEqual([answer.job_id]);
  });

  /** A done job whose worker vanishes right after the follow-up reached the node, which loses the job later. */
  async function followupLostLater() {
    const w = world();
    const a = w.worker({ key: workerA });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    a.worker.stop();
    a.link.reachable = false;
    expect(await w.bridge.send(job_id, 'Add a title.')).toEqual({ job_id, seq: 1, restarted: false });
    await w.clock.advanceAsync(120_000);
    expect(w.store.getJob(queen.id, job_id)?.state).toBe('lost');
    return { w, job_id };
  }

  it('carries a follow-up lost with its worker on in a new job when status finds it, and a second status restarts nothing', async () => {
    const { w, job_id } = await followupLostLater();
    const first = await w.bridge.status(job_id);
    expect(first.restarted_as).toBeDefined();
    expect(first.restarted_as).not.toBe(job_id);
    expect((await w.bridge.status(job_id)).restarted_as).toBe(first.restarted_as);
    expect(w.store.listJobs(queen.id)).toHaveLength(2);
    expect(w.jobOf(first.restarted_as!).run).toMatchObject({ instructions: `${SUMMARISE.instructions}\n\nAdd a title.` });
    // The queen that sends the same text again gets the job that carries it, not a third.
    expect(await w.bridge.send(job_id, 'Add a title.')).toEqual({ job_id: first.restarted_as, seq: 0, restarted: true });
    expect(w.store.listJobs(queen.id)).toHaveLength(2);

    w.worker({ key: workerB });
    expect((await w.during(w.bridge.wait(first.restarted_as!, 300_000), 300_000)).state).toBe('done');
  });

  it('a wait on the old job returns the new one without a second call', async () => {
    const { w, job_id } = await followupLostLater();
    const view = await w.during(w.bridge.wait(job_id, 10_000), 10_000);
    expect(view).toMatchObject({ state: 'lost', settled: true });
    expect(view.restarted_as).toBeDefined();
  });

  it('submits the same new job again when the submit of a restart got no reply', async () => {
    const { w, job_id } = await followupLostLater();
    const submit = w.link.submit.bind(w.link);
    let lose = true;
    w.link.submit = async (envelope) => {
      const answer = await submit(envelope);
      if (lose) throw new Error('the reply was lost');
      return answer;
    };
    expect(await codeOf(w.during(w.bridge.status(job_id), 600_000))).toBe('unavailable');
    lose = false;
    const view = await w.bridge.status(job_id);
    expect(w.store.listJobs(queen.id).map((job) => job.job_id).sort()).toEqual([job_id, view.restarted_as].sort());
  });

  it('leaves a lost job with no follow-up waiting as it is', async () => {
    const w = world();
    const a = w.worker({ key: workerA, script: { ...SUMMARY, end: { kind: 'hang' } } });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE], attempts: 1 });
    await w.clock.advanceAsync(25_000);
    a.worker.stop();
    a.link.reachable = false;
    await w.clock.advanceAsync(120_000);
    const view = await w.bridge.status(job_id);
    expect(view.state).toBe('lost');
    expect(view.restarted_as).toBeUndefined();
    expect(w.store.listJobs(queen.id)).toHaveLength(1);
  });

  const LIMITED: FakeScript = { files: [{ name: 'half.md', content: 'half\n' }], end: { kind: 'crash', at_ms: 50_000, error: 'usage limit reached', reason: 'provider_rate_limited' } };
  const failsFirst = (_job: unknown, followup?: unknown): FakeScript => (followup === undefined ? LIMITED : SUMMARY);

  /** An agent job that ended failed on worker A, which keeps its folder as long as `keep_idle_ms` says. */
  async function failedJob(keep_idle_ms = 1_800_000, script: WorkerSetup['script'] = failsFirst) {
    const w = world();
    const a = w.worker({ key: workerA, script, policy: { keep_idle_ms } });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE], attempts: 1 });
    const view = await w.during(w.bridge.wait(job_id, 60_000), 60_000);
    expect(view.state).toBe('failed');
    return { w, a, job_id, view };
  }

  it('goes on in the folder of a failed job, which status names with its worker and its time; a repeat changes nothing, and it ends done', async () => {
    const { w, a, job_id, view } = await failedJob();
    // Already in the answer of the wait that saw it end.
    expect(view.kept).toEqual({ worker: workerA.id, until_ms: T0 + 50_000 + 1_800_000 });
    expect(view.summary).toMatch(new RegExp(`^Failed .* on worker ${fingerprint(workerA.id)}: the model provider rate-limited the worker\\. .*Its folder is kept on worker ${fingerprint(workerA.id)} for another (30m|29m \\d+s), until about \\d\\d:\\d\\d UTC: send goes on in it, in the same session if there is one; close drops it\\.$`));
    const first = await w.bridge.send(job_id, 'Go on.');
    expect(first).toEqual({ job_id, seq: 1, restarted: false });
    expect(await w.bridge.send(job_id, 'Go on.')).toEqual(first);
    expect(w.store.listFollowups(queen.id, job_id)).toHaveLength(1);
    expect((await w.during(w.bridge.wait(job_id, 120_000), 120_000)).state).toBe('done');
    expect(await w.bridge.result(job_id)).toMatchObject({ seq: 1, status: 'done' });
    expect(a.runner.runs.map((run) => run.seq)).toEqual([0, 1]);
    expect(await w.bridge.send(job_id, 'Go on.')).toEqual(first);
    expect(w.store.listJobs(queen.id)).toHaveLength(1);
  });

  it('a turn that fails again keeps the folder too, and status says that the same words would be a repeat', async () => {
    const { w, a, job_id } = await failedJob(1_800_000, LIMITED);
    await w.bridge.send(job_id, 'Go on.');
    const view = await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    expect(view.state).toBe('failed');
    expect(view.summary).toMatch(/send in new words \(the same text again is taken as a repeat\) goes on in it/);
    expect(await w.bridge.send(job_id, 'Go on.')).toMatchObject({ seq: 1 });
    expect(await w.bridge.send(job_id, 'Go on, the limit is over.')).toEqual({ job_id, seq: 2, restarted: false });
    await w.clock.advanceAsync(80_000);
    expect(a.runner.runs.map((run) => run.seq)).toEqual([0, 1, 2]);
  });

  it('once its worker no longer keeps it, status says that it is gone, and send carries on in a new job, the same one for a repeat', async () => {
    const { w, job_id } = await failedJob(120_000);
    await w.clock.advanceAsync(120_000);
    const gone = await w.bridge.status(job_id);
    expect(gone).not.toHaveProperty('kept');
    expect(gone.summary).toMatch(/Its folder is no longer kept: send carries on in a new job, with the files of this result under previous\/\.$/);

    const answer = await w.bridge.send(job_id, 'Go on.');
    expect(answer).toMatchObject({ seq: 0, restarted: true });
    expect(await w.bridge.send(job_id, 'Go on.')).toEqual(answer);
    expect(w.store.listJobs(queen.id)).toHaveLength(2);
    const next = w.jobOf(answer.job_id);
    expect(next.run).toMatchObject({ instructions: `${SUMMARISE.instructions}\n\nGo on.` });
    expect(next.inputs.map((input) => input.path)).toEqual([NOTES.path, `${PREVIOUS_DIR}/half.md`]);
    const after = await w.bridge.status(job_id);
    expect(after.restarted_as).toBe(answer.job_id);
    expect(after.summary).not.toContain('folder');
  });

  it('a follow-up to a failed job lost with its worker is carried on in one new job', async () => {
    const { w, a, job_id } = await failedJob();
    a.worker.stop();
    a.link.reachable = false;
    expect(await w.bridge.send(job_id, 'Go on.')).toEqual({ job_id, seq: 1, restarted: false });
    await w.clock.advanceAsync(120_000);
    const { state, restarted_as } = await w.bridge.status(job_id);
    expect(state).toBe('lost');
    expect(restarted_as).toBeDefined();
    expect((await w.bridge.status(job_id)).restarted_as).toBe(restarted_as);
    expect(w.store.listJobs(queen.id)).toHaveLength(2);
  });

  it('does not say that the folder is kept while its worker has not said so, as one of before never does', async () => {
    const w = world();
    const a = w.worker({ key: workerA, script: failsFirst });
    const beat = a.link.heartbeat.bind(a.link);
    a.link.heartbeat = (leaseId, { progress: { keep_ms: _, ...progress }, ...rest }) => beat(leaseId, { ...rest, progress });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE], attempts: 1 });
    const view = await w.during(w.bridge.wait(job_id, 60_000), 60_000);
    expect(view.kept).toEqual({ worker: workerA.id, until_ms: null });
    expect(view.summary).toMatch(/Whether its folder is kept, worker [0-9a-f]+ has not said/);
  });

  it('a close lets the folder of a failed job go, and nothing speaks of it after', async () => {
    const { w, a, job_id } = await failedJob();
    expect(a.worker.holdings()).toHaveLength(1);
    const closed = await w.bridge.close(job_id);
    expect(closed).toMatchObject({ state: 'closed' });
    expect(closed).not.toHaveProperty('kept');
    await w.clock.advanceAsync(20_000);
    expect(a.worker.holdings()).toEqual([]);
  });

  it('refuses, and notes nothing of, a follow-up to a job given back to the queue, to one refused, and to a failed command', async () => {
    const w = world();
    const a = w.worker({ key: workerA, script: LIMITED });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE], attempts: 2 });
    await w.clock.advanceAsync(60_000);
    // It has a failed result, of a worker that has nothing more to do with it.
    expect((await w.bridge.result(job_id)).status).toBe('failed');
    expect((await w.bridge.status(job_id)).state).toBe('queued');
    expect(await codeOf(w.bridge.send(job_id, 'Go on.'))).toBe('state_conflict');
    a.worker.stop();
    const b = w.worker({ key: workerB, script: { end: { kind: 'hang' } } });
    await w.clock.advanceAsync(5_000);
    expect(await codeOf(w.bridge.send(job_id, 'Go on.'))).toBe('state_conflict');
    // Lost after that, it is not carried on with words the queen was told were not taken.
    b.worker.stop();
    b.link.reachable = false;
    await w.clock.advanceAsync(120_000);
    const lost = await w.bridge.status(job_id);
    expect(lost.state).toBe('lost');
    expect(lost).not.toHaveProperty('restarted_as');
    expect(w.store.listJobs(queen.id)).toHaveLength(1);

    for (const [run, end] of [
      [SUMMARISE, { kind: 'refuse', at_ms: 1_000, reason: 'policy_image', message: 'no' }],
      [BUILD, { kind: 'exit', at_ms: 1_000, code: 2 }],
    ] as Array<[Run, FakeScript['end']]>) {
      const other = world();
      other.worker({ key: workerA, script: { end } });
      const started = await other.bridge.start({ run, attempts: 1 });
      await other.clock.advanceAsync(5_000);
      const view = await other.bridge.status(started.job_id);
      expect(view.state).toBe('failed');
      expect(view.summary).not.toContain('folder');
      expect(await codeOf(other.bridge.send(started.job_id, 'Go on.'))).toBe('state_conflict');
    }
  });

  it('a send to a job that is not done yet is a state_conflict', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    expect(await codeOf(w.bridge.send(job_id, 'Hurry.'))).toBe('state_conflict');
  });
});

describe('bridge: a worker taken out while it runs', () => {
  function editable() {
    let next: string[] | null = null;
    const w = world(() => {
      const given = next;
      next = null;
      return given;
    });
    return { ...w, accept: (workers: string[]) => (next = workers) };
  }

  it('refuses the result it still sends, and tries the job elsewhere with the attempts left', async () => {
    const w = editable();
    const a = w.worker({ key: workerA });
    const { job_id } = await w.during(w.bridge.start({ run: BUILD, files: [NOTES_FILE] }), 1_000);
    await w.during(w.bridge.status(job_id), 20_000);
    w.accept([workerB.id]);
    await w.bridge.workers();
    await w.clock.advanceAsync(60_000);
    expect(await codeOf(w.bridge.result(job_id))).toBe('bad_signature');
    const view = await w.bridge.status(job_id);
    expect(view.restarted_as).toBeDefined();
    expect(w.jobOf(view.restarted_as!)).toMatchObject({ workers: { allow: [workerB.id] }, attempts: 2, run: BUILD });
    // Asked again, the same new job.
    expect((await w.bridge.status(job_id)).restarted_as).toBe(view.restarted_as);
    expect(w.store.listJobs(queen.id)).toHaveLength(2);

    a.worker.stop();
    w.worker({ key: workerB });
    const done = await w.during(w.bridge.wait(view.restarted_as!, 120_000), 120_000);
    expect(done.state).toBe('done');
    expect((await w.bridge.result(view.restarted_as!)).worker).toBe(workerB.id);
  });

  it('does not make again by itself a job that ended before the worker was taken out', async () => {
    const w = editable();
    w.worker({ key: workerA });
    const { job_id } = await w.during(w.bridge.start({ run: BUILD }), 90_000);
    expect((await w.bridge.result(job_id)).status).toBe('done');
    w.accept([workerB.id]);
    await w.clock.advanceAsync(1_000);
    expect((await w.bridge.status(job_id)).restarted_as).toBeUndefined();
    expect(await codeOf(w.bridge.result(job_id))).toBe('bad_signature');
    expect(w.store.listJobs(queen.id)).toHaveLength(1);
  });

  it('does not make a job again for a result of another job that the node files under it', async () => {
    const w = editable();
    const a = w.worker({ key: workerA });
    const other = await w.during(w.bridge.start({ run: BUILD }), 90_000);
    const [ofOther] = w.store.listResults(queen.id, other.job_id);
    a.worker.stop();
    w.accept([workerB.id]);
    await w.bridge.workers();
    w.worker({ key: workerB });
    const { job_id } = await w.during(w.bridge.start({ run: BUILD }), 90_000);
    expect((await w.bridge.result(job_id)).worker).toBe(workerB.id);
    // Signed by the worker taken out, well and truly, but for the other job.
    w.store.putResult({ ...ofOther!, job_id, lease_id: 'filed-here-by-the-node' });
    expect((await w.bridge.status(job_id)).restarted_as).toBeUndefined();
    expect(w.store.listJobs(queen.id)).toHaveLength(2);
    expect((await w.bridge.result(job_id)).set_aside).toHaveLength(1);
  });

  it('names only the workers accepted now in a new job, and starts none when there are none', async () => {
    const w = editable();
    w.accept([workerB.id]);
    const { job_id } = await w.during(w.bridge.start({ run: BUILD }), 1_000);
    expect(w.jobOf(job_id).workers.allow).toEqual([workerB.id]);
    w.accept([]);
    expect(await codeOf(w.bridge.start({ run: BUILD }))).toBe('bad_request');
    expect(w.store.listJobs(queen.id)).toHaveLength(1);
  });
});

describe('bridge: lost workers, stop, close', () => {
  it('a job whose first worker vanishes ends done through a second worker without the caller doing anything', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    const a = w.worker({ key: workerA });
    await w.clock.advanceAsync(25_000);
    expect(w.store.getJob(queen.id, job_id)?.state).toBe('running');
    a.worker.stop();
    a.link.reachable = false;
    w.worker({ key: workerB });

    const view = await w.during(w.bridge.wait(job_id, 600_000), 600_000);
    expect(view).toMatchObject({ state: 'done', attempts_used: 2 });
    expect((await w.bridge.result(job_id)).worker).toBe(workerB.id);
  });

  it('stop cancels the job, and a second stop answers the same', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: BUILD });
    const first = await w.bridge.stop(job_id, 'not needed');
    const second = await w.bridge.stop(job_id, 'not needed');
    expect(first).toMatchObject({ state: 'cancelled', reason: 'cancelled' });
    expect(second).toEqual(first);
  });

  it('close lets the node drop the job, and a second close answers the same', async () => {
    const w = world();
    w.worker({ key: workerA });
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    const first = await w.bridge.close(job_id);
    const second = await w.bridge.close(job_id);
    expect(first).toMatchObject({ state: 'closed', reason: 'closed' });
    expect(second).toEqual(first);
    expect(w.store.listResults(queen.id, job_id)).toEqual([]);
  });
});

/** Changes a signed payload and keeps the old signature, as a node that edits a result would. */
function rewrite(envelope: Envelope, change: (payload: Record<string, unknown>) => Record<string, unknown>): Envelope {
  const payload = JSON.parse(fromUtf8(fromBase64Url(envelope.payload)!)) as Record<string, unknown>;
  return { ...envelope, payload: toBase64Url(utf8(JSON.stringify(change(payload)))) };
}

describe('bridge: what an agent is to work by', () => {
  const RULES = { path: 'context/AGENTS.md', bytes: utf8('Use Vuetify.\n') };
  const BRINGS: Run = { ...SUMMARISE, context: [RULES.path] } as Run;
  const before = { kinds: ['agent' as const], adapters: ['fake'], sandboxes: ['docker' as const], images: [], resources: {}, queens: [queen.id], free_slots: 1 };

  it('reaches the worker sealed: the node cannot tell that the job brings any', async () => {
    const w = world();
    const a = w.worker({ key: workerA });
    await w.clock.advanceAsync(1_000);
    const { job_id } = await w.bridge.start({ run: BRINGS, files: [RULES] });
    expect(fromUtf8(fromBase64Url(w.store.getJob(queen.id, job_id)!.envelope.payload)!)).not.toContain('context');
    expect(await w.during(w.bridge.wait(job_id, 120_000), 120_000)).toMatchObject({ state: 'done', context: [RULES.path] });
    expect(a.runner.runs).toHaveLength(1);
    expect(w.jobOf(job_id).run).toEqual(BRINGS);
  });

  it('a worker of before, which would run the agent without it in silence, is left out, and so is one never seen', async () => {
    const w = world();
    w.node.leases.claim(workerA.id, 'by-hand', before);
    await expect(w.bridge.start({ run: BRINGS, files: [RULES] })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/no worker of this queen says that its agents get the context/) });
    expect(w.store.listJobs(queen.id)).toEqual([]);
    // With none it goes where it always did.
    const plain = await w.bridge.start({ run: SUMMARISE });
    expect(w.jobOf(plain.job_id).workers.deny).toEqual([]);
    w.worker({ key: workerB });
    await w.clock.advanceAsync(1_000);
    expect((await w.bridge.workers()).map((worker) => worker.context)).toEqual([undefined, true]);
    const { job_id } = await w.bridge.start({ run: BRINGS, files: [RULES] });
    expect(w.jobOf(job_id).workers.deny).toEqual([workerA.id]);
  });

  it('goes on with the job that takes the place of one whose worker is gone', async () => {
    const w = world();
    const a = w.worker({ key: workerA });
    await w.clock.advanceAsync(1_000);
    const { job_id } = await w.bridge.start({ run: BRINGS, files: [RULES] });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    a.worker.stop();
    a.link.reachable = false;
    await w.clock.advanceAsync(120_000);
    const next = w.jobOf((await w.bridge.send(job_id, 'Add a title.')).job_id);
    expect(next.run).toEqual({ ...BRINGS, instructions: `${SUMMARISE.kind === 'agent' ? SUMMARISE.instructions : ''}\n\nAdd a title.` });
    expect(next.inputs.map((input) => input.path)).toContain(RULES.path);
  });

  it('counts with the model: neither a worker without the one nor one without the other gets the job', async () => {
    const w = world();
    w.node.leases.claim(workerA.id, 'by-hand', { ...before, models: { fake: 'sonnet' } });
    w.worker({ key: workerB, policy: { models: { fake: ['haiku'] } } });
    await w.clock.advanceAsync(1_000);
    await expect(w.bridge.start({ run: { ...BRINGS, model: 'sonnet' } as Run, files: [RULES] })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/has the model sonnet/) });
    const { job_id } = await w.bridge.start({ run: { ...BRINGS, model: 'haiku' } as Run, files: [RULES] });
    expect(w.jobOf(job_id).workers.deny).toEqual([workerA.id]);
  });
});

describe('bridge: the model a job asks for', () => {
  const asks = (model: string, adapters = ['fake']): Run => ({ kind: 'agent', instructions: 'x', adapters, model });
  const LIMITED: FakeScript = { end: { kind: 'crash', at_ms: 1_000, error: 'You have hit your usage limit', reason: 'provider_rate_limited' } };

  it('the job leaves out the workers that do not have it, by what each says, and the one that has it runs it', async () => {
    const w = world();
    const a = w.worker({ key: workerA, policy: { models: { fake: ['sonnet', 'haiku'] } } });
    const b = w.worker({ key: workerB, policy: { models: { fake: ['deepseek-pro', 'deepseek-flash'] } } });
    await w.clock.advanceAsync(1_000);
    expect((await w.bridge.workers()).map((worker) => worker.models)).toEqual([{ fake: ['sonnet', 'haiku'] }, { fake: ['deepseek-pro', 'deepseek-flash'] }]);
    const { job_id } = await w.bridge.start({ run: asks('deepseek-flash') });
    expect(w.jobOf(job_id).workers).toEqual({ allow: [workerA.id, workerB.id], deny: [workerA.id] });
    expect(await w.during(w.bridge.wait(job_id, 120_000), 120_000)).toMatchObject({ state: 'done' });
    expect([a.runner.runs.length, b.runner.runs.length]).toEqual([0, 1]);
  });

  it('one no accepted worker has is refused at once, saying which there are, and never reaches the node', async () => {
    const w = world();
    w.worker({ key: workerA, policy: { models: { fake: ['sonnet', 'haiku'] } } });
    await w.clock.advanceAsync(1_000);
    // workerB has never been seen: it does not make a wrong name wait for it.
    await expect(w.bridge.start({ run: asks('sonet') })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/no worker of this queen has the model sonet for fake\./), details: { models: { fake: ['sonnet', 'haiku'] } } });
    await expect(w.bridge.start({ run: asks('sonnet', ['other']) })).rejects.toMatchObject({ code: 'bad_request', details: { models: { other: [] } } });
    await expect(w.bridge.start({ run: asks('sonnet'), deny: [workerA.id] })).resolves.toMatchObject({ job_id: expect.any(String) });
    expect(w.store.listJobs(queen.id)).toHaveLength(1);
  });

  it('goes to a worker that names no model, which takes any, and is not looked at when no worker was ever seen', async () => {
    const w = world();
    const early = await w.bridge.start({ run: asks('anything') });
    expect(w.jobOf(early.job_id).workers.deny).toEqual([]);
    w.worker({ key: workerA });
    w.worker({ key: workerB, policy: { models: { fake: ['sonnet'] } } });
    await w.clock.advanceAsync(1_000);
    const { job_id } = await w.bridge.start({ run: asks('anything') });
    expect(w.jobOf(job_id).workers.deny).toEqual([workerB.id]);
  });

  it('reads the one name a worker of before sends as a list of one', async () => {
    const w = world();
    w.node.leases.claim(workerA.id, 'by-hand', { kinds: ['agent'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, queens: [queen.id], free_slots: 1, models: { fake: 'deepseek-pro' } });
    expect((await w.bridge.workers())[0]!.models).toEqual({ fake: ['deepseek-pro'] });
    await expect(w.bridge.start({ run: asks('sonnet') })).rejects.toMatchObject({ code: 'bad_request' });
    await w.bridge.start({ run: asks('deepseek-pro') });
  });

  it('a start repeated while the first still asks the node makes one job', async () => {
    const w = world();
    w.worker({ key: workerA, policy: { models: { fake: ['sonnet'] } } });
    await w.clock.advanceAsync(1_000);
    const [one, two] = await Promise.all([1, 2].map(() => w.bridge.start({ run: asks('sonnet'), requestId: 'same' })));
    expect(two).toEqual(one);
    expect(w.store.listJobs(queen.id)).toHaveLength(1);
  });

  it('a model whose provider is out waits for it while the others of the same CLI go on, and workers says which', async () => {
    const w = world();
    const providers = { fake: [{ models: ['sonnet'] }, { env: 'deepseek.env', models: ['deepseek-pro', 'deepseek-flash'] }] };
    const seen: string[] = [];
    let limited = true;
    w.worker({
      key: workerA,
      policy: { providers },
      script: (job) => {
        const model = job.run.kind === 'agent' ? (job.run.model ?? '') : '';
        seen.push(model);
        return model.startsWith('deepseek') && limited ? LIMITED : SUMMARY;
      },
    });
    await w.clock.advanceAsync(1_000);
    const first = await w.bridge.start({ run: asks('deepseek-pro'), attempts: 1 });
    await w.clock.advanceAsync(20_000);
    expect(await w.bridge.status(first.job_id)).toMatchObject({ state: 'failed', reason: 'provider_rate_limited' });
    limited = false;

    const flash = await w.bridge.start({ run: asks('deepseek-flash') });
    const sonnet = await w.bridge.start({ run: asks('sonnet') });
    await w.clock.advanceAsync(90_000);
    expect(seen).toEqual(['deepseek-pro', 'sonnet']);
    expect(await w.bridge.status(sonnet.job_id)).toMatchObject({ state: 'done' });
    expect(await w.bridge.status(flash.job_id)).toMatchObject({ state: 'queued', reason: 'workers_paused', attempts_used: 1 });
    const [worker] = await w.bridge.workers();
    expect(worker).toMatchObject({ adapters: ['fake'], paused: [{ adapter: 'fake', why: 'rate_limited', models: ['deepseek-pro', 'deepseek-flash'] }] });
    expect(worker!.summary).toMatch(/fake, some of its models \(in paused\): rate limited by its provider, so it takes no job for them for another \d+m/);
    expect(worker!.summary).not.toMatch(/deepseek|sonnet/);
    expect(worker!.worker_said).toBe('adapter fake has sonnet, deepseek-pro, deepseek-flash; paused of fake: deepseek-pro, deepseek-flash');

    expect(await w.during(w.bridge.wait(flash.job_id, 600_000), 600_000)).toMatchObject({ state: 'done' });
    expect(seen).toEqual(['deepseek-pro', 'sonnet', 'deepseek-flash']);
  });

  it('a job given back for a model that is out goes to another worker that has it, at once', async () => {
    const w = world();
    const providers = { fake: [{ models: ['sonnet'] }, { env: 'deepseek.env', models: ['deepseek-pro'] }] };
    const a = w.worker({ key: workerA, policy: { providers }, script: LIMITED });
    await w.clock.advanceAsync(1_000);
    const { job_id } = await w.bridge.start({ run: asks('deepseek-pro') });
    await w.clock.advanceAsync(20_000);
    expect(await w.bridge.status(job_id)).toMatchObject({ state: 'queued', attempts_used: 1 });
    const b = w.worker({ key: workerB, policy: { providers } });
    await w.clock.advanceAsync(60_000);
    expect(await w.bridge.status(job_id)).toMatchObject({ state: 'done', attempts_used: 2 });
    expect([a.runner.runs.length, b.runner.runs.length]).toEqual([1, 1]);
  });
});
