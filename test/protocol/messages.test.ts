import { describe, expect, it } from 'vitest';
import {
  ALL_REASONS,
  JobSchema,
  REASONS_BY_STATUS,
  RESULT_STATUSES,
  ResultSecretSchema,
  SealedResultSchema,
  isSafeRelativePath,
  keyPairFromSeed,
} from '../../src/protocol/index.ts';
import { SeededRandom, agentJob, commandJob } from '../../src/testkit/index.ts';

const random = new SeededRandom(1);
const project = keyPairFromSeed(random.bytes(32));
const donor = keyPairFromSeed(random.bytes(32));

describe('safe relative paths', () => {
  it.each(['a', 'a/b.txt', 'dir.with.dots/file', 'ünïcode/ñ', '...', 'a/..b'])('accepts %j', (path) => {
    expect(isSafeRelativePath(path)).toBe(true);
  });

  it.each(['', '/etc/passwd', '..', '../a', 'a/../b', 'a/..', './a', 'a/./b', 'a//b', 'a/', 'a\\b', 'a\u0000b', 'a\nb', 'x'.repeat(1025)])(
    'rejects %j',
    (path) => {
      expect(isSafeRelativePath(path)).toBe(false);
    },
  );
});

describe('job', () => {
  it('fills in defaults', () => {
    const job = JobSchema.parse(commandJob(project, random));
    expect(job.inputs).toEqual([]);
    expect(job.attempts).toBe(1);
    expect(job.donors).toEqual({ allow: [], deny: [] });
    expect(job.needs).toEqual({
      sandbox: 'docker',
      resources: {},
      egress: [],
      max_wall_s: 3600,
      max_out_bytes: 50 * 1024 * 1024,
      stall_s: 300,
      caches: [],
    });
  });

  it('accepts both kinds of work', () => {
    expect(JobSchema.parse(agentJob(project, random)).run.kind).toBe('agent');
    expect(JobSchema.parse(commandJob(project, random)).run.kind).toBe('command');
  });

  it('takes as context files and folders the job itself carries', () => {
    const inputs = [
      { kind: 'blob', sha256: 'a'.repeat(64), size: 1, path: 'context/AGENTS.md' },
      { kind: 'archive', sha256: 'b'.repeat(64), size: 1, path: 'context/cms' },
    ];
    const context = inputs.map((input) => input.path);
    const run = { kind: 'agent', instructions: 'x', adapters: ['fake'], context };
    expect(JobSchema.parse({ ...agentJob(project, random), run, inputs }).run).toEqual(run);
  });

  it('ignores fields it does not know', () => {
    const job = JobSchema.parse({ ...commandJob(project, random), from_the_future: 1 });
    expect(job).not.toHaveProperty('from_the_future');
  });

  const invalid: Array<[string, (job: ReturnType<typeof agentJob>) => unknown]> = [
    ['an unknown kind of run', (job) => ({ ...job, run: { kind: 'magic' } })],
    ['an agent run without instructions', (job) => ({ ...job, run: { kind: 'agent', adapters: ['fake'] } })],
    ['an agent run without adapters', (job) => ({ ...job, run: { kind: 'agent', instructions: 'x', adapters: [] } })],
    ['a context that is empty', (job) => ({ ...job, run: { ...job.run, context: [] } })],
    ['a context the job does not carry', (job) => ({ ...job, run: { ...job.run, context: ['context/AGENTS.md'] } })],
    ['a context named twice', (job) => ({ ...job, run: { ...job.run, context: ['a', 'a'] }, inputs: [{ kind: 'blob', sha256: 'a'.repeat(64), size: 1, path: 'a' }] })],
    ['a context in a git tree, which may hold links', (job) => ({ ...job, run: { ...job.run, context: ['r'] }, inputs: [{ kind: 'git', url: 'https://example.org/r.git', commit: 'a'.repeat(40), path: 'r' }] })],
    ['a command run without argv', (job) => ({ ...job, run: { kind: 'command', argv: [] } })],
    ['an expiry before creation', (job) => ({ ...job, expires_at_ms: job.created_at_ms })],
    ['a job id that is not 32 hex chars', (job) => ({ ...job, job_id: 'abc' })],
    ['a project that is not a key', (job) => ({ ...job, project: 'me' })],
    ['an input that escapes the workspace', (job) => ({ ...job, inputs: [{ kind: 'blob', sha256: 'a'.repeat(64), size: 1, path: '../x' }] })],
    ['an input written into out/', (job) => ({ ...job, inputs: [{ kind: 'blob', sha256: 'a'.repeat(64), size: 1, path: 'out/x' }] })],
    ['two inputs at the same path', (job) => ({ ...job, inputs: [1, 2].map(() => ({ kind: 'blob', sha256: 'a'.repeat(64), size: 1, path: 'x' })) })],
    ['a git input without a full commit', (job) => ({ ...job, inputs: [{ kind: 'git', url: 'https://example.org/r.git', commit: 'main', path: 'r' }] })],
    ['an input over plain http', (job) => ({ ...job, inputs: [{ kind: 'url', url: 'http://example.org/x', sha256: 'a'.repeat(64), path: 'x' }] })],
    ['an image that is not pinned by digest', (job) => ({ ...job, needs: { image: 'node:22' } })],
    ['an unknown sandbox', (job) => ({ ...job, needs: { sandbox: 'vm' } })],
    ['an empty setup', (job) => ({ ...job, needs: { setup: '' } })],
    ['a setup too long to be read', (job) => ({ ...job, needs: { setup: 'x'.repeat(16_385) } })],
    ['an egress entry that is not a hostname', (job) => ({ ...job, needs: { egress: ['https://example.org/path'] } })],
    ['a relative cache path', (job) => ({ ...job, needs: { caches: [{ name: 'gradle', path: 'cache' }] } })],
    ['a cache path with ..', (job) => ({ ...job, needs: { caches: [{ name: 'gradle', path: '/a/../b' }] } })],
    ['two caches with one name', (job) => ({ ...job, needs: { caches: [{ name: 'c', path: '/a' }, { name: 'c', path: '/b' }] } })],
    ['zero attempts', (job) => ({ ...job, attempts: 0 })],
    ['a donor filter with a non-key', (job) => ({ ...job, donors: { allow: ['bob'] } })],
  ];

  it.each(invalid)('rejects %s', (_name, change) => {
    expect(JobSchema.safeParse(change(agentJob(project, random))).success).toBe(false);
  });

  it('takes the hardware a job asks for, and refuses an architecture or system it does not know', () => {
    const resources = { arch: 'amd64', os: 'linux', gpus: [{ model: 'Big', memory_mb: 16_000 }, {}] };
    const asks = (asked: unknown) => JobSchema.safeParse({ ...commandJob(project, random), needs: { resources: asked } });
    expect(asks(resources).data?.needs.resources).toEqual(resources);
    for (const wrong of [{ arch: 'x86' }, { os: 'mac' }, { gpus: [{ memory_mb: 0 }] }, { gpus: {} }]) expect(asks(wrong).success).toBe(false);
  });

  it('takes a folder as an archive input, with a hash, a size and a safe path as a blob has', () => {
    const archive = { kind: 'archive', sha256: 'a'.repeat(64), size: 10, path: 'repo' };
    const asks = (input: unknown) => JobSchema.safeParse({ ...commandJob(project, random), inputs: [input] });
    expect(asks(archive).data?.inputs).toEqual([archive]);
    for (const wrong of [{ ...archive, path: '../repo' }, { ...archive, path: 'out' }, { ...archive, sha256: 'a' }, { ...archive, size: -1 }, { kind: 'archive', path: 'repo' }]) {
      expect(asks(wrong).success).toBe(false);
    }
  });

  it('accepts a pinned image, host sandbox, caches and resources', () => {
    const job = JobSchema.parse(
      commandJob(project, random, {
        needs: {
          image: `docker.io/library/node@sha256:${'e'.repeat(64)}`,
          sandbox: 'host',
          resources: { cpu: 8, memory_mb: 16384, gpu: true },
          egress: ['github.com', 'registry.npmjs.org'],
          caches: [{ name: 'gradle', path: '/root/.gradle' }],
        },
      }),
    );
    expect(job.needs.sandbox).toBe('host');
  });

  it('takes a setup, and keeps it in the clear part of a sealed job', () => {
    const setup = 'apt-get update && apt-get install -y vlc';
    expect(JobSchema.parse(commandJob(project, random, { needs: { setup } })).needs.setup).toBe(setup);
    expect(JobSchema.parse(commandJob(project, random)).needs.setup).toBeUndefined();
  });

  it('takes the need of a Docker of its own, true or false and nothing else, and says nothing of it when the job does not', () => {
    expect(JobSchema.parse(commandJob(project, random, { needs: { docker: true } })).needs.docker).toBe(true);
    expect(JobSchema.parse(commandJob(project, random, { needs: { docker: false } })).needs.docker).toBe(false);
    expect(JobSchema.parse(commandJob(project, random)).needs).not.toHaveProperty('docker');
    expect(JobSchema.safeParse({ ...commandJob(project, random), needs: { docker: 'yes' } }).success).toBe(false);
  });
});

describe('result', () => {
  it('gives every status its own closed list of reasons, with no reason in two lists', () => {
    expect(Object.keys(REASONS_BY_STATUS).sort()).toEqual([...RESULT_STATUSES].sort());
    expect(new Set(ALL_REASONS).size).toBe(ALL_REASONS.length);
  });

  const clear = { job_id: 'c'.repeat(32), job_sha256: 'd'.repeat(64), seq: 0, donor: donor.id, started_at_ms: 1, finished_at_ms: 2 };

  it('accepts each reason only under its own status', () => {
    for (const status of RESULT_STATUSES) {
      for (const reason of ALL_REASONS) {
        const belongs = (REASONS_BY_STATUS[status] as readonly string[]).includes(reason);
        expect(SealedResultSchema.safeParse({ ...clear, status, reason }).success, `${status} + ${reason}`).toBe(belongs);
      }
    }
  });

  it('rejects an unknown sandbox', () => {
    expect(SealedResultSchema.safeParse({ ...clear, status: 'done', sandbox: 'docker' }).success).toBe(true);
    expect(SealedResultSchema.safeParse({ ...clear, status: 'done', sandbox: 'vm' }).success).toBe(false);
  });

  it('rejects a file outside out/, which only the sealed part names', () => {
    const file = { size: 1, sha256: 'a'.repeat(64), stored: 'b'.repeat(64), key: 'A'.repeat(43) };
    expect(ResultSecretSchema.safeParse({ files: [{ ...file, name: 'summary.md' }] }).success).toBe(true);
    expect(ResultSecretSchema.safeParse({ files: [{ ...file, name: '../secret' }] }).success).toBe(false);
  });
});
