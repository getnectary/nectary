import { describe, expect, it } from 'vitest';
import {
  ALL_REASONS,
  JobSchema,
  REASONS_BY_STATUS,
  RESULT_STATUSES,
  ResultSchema,
  isSafeRelativePath,
  keyPairFromSeed,
} from '../../src/protocol/index.ts';
import { SeededRandom, agentJob, commandJob, doneResult } from '../../src/testkit/index.ts';

const random = new SeededRandom(1);
const project = keyPairFromSeed(random.bytes(32));
const donor = keyPairFromSeed(random.bytes(32));
const jobRef = { job_id: 'c'.repeat(32), sha256: 'd'.repeat(64) };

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

  it('ignores fields it does not know', () => {
    const job = JobSchema.parse({ ...commandJob(project, random), from_the_future: 1 });
    expect(job).not.toHaveProperty('from_the_future');
  });

  const invalid: Array<[string, (job: ReturnType<typeof agentJob>) => unknown]> = [
    ['an unknown kind of run', (job) => ({ ...job, run: { kind: 'magic' } })],
    ['an agent run without instructions', (job) => ({ ...job, run: { kind: 'agent', adapters: ['fake'] } })],
    ['an agent run without adapters', (job) => ({ ...job, run: { kind: 'agent', instructions: 'x', adapters: [] } })],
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
});

describe('result', () => {
  it('accepts a done result and fills in defaults', () => {
    const result = ResultSchema.parse(doneResult(donor, jobRef, { files: undefined }));
    expect(result.files).toEqual([]);
    expect(result.claimed).toEqual({});
    expect(result.timings).toEqual({});
  });

  it('gives every status its own closed list of reasons, with no reason in two lists', () => {
    expect(Object.keys(REASONS_BY_STATUS).sort()).toEqual([...RESULT_STATUSES].sort());
    expect(new Set(ALL_REASONS).size).toBe(ALL_REASONS.length);
  });

  it('accepts each reason only under its own status', () => {
    for (const status of RESULT_STATUSES) {
      for (const reason of ALL_REASONS) {
        const belongs = (REASONS_BY_STATUS[status] as readonly string[]).includes(reason);
        const parsed = ResultSchema.safeParse(doneResult(donor, jobRef, { status, reason }));
        expect(parsed.success, `${status} + ${reason}`).toBe(belongs);
      }
    }
  });

  it('rejects a reason on done and a missing reason elsewhere', () => {
    expect(ResultSchema.safeParse(doneResult(donor, jobRef, { reason: 'wall_time' })).success).toBe(false);
    expect(ResultSchema.safeParse(doneResult(donor, jobRef, { status: 'failed' })).success).toBe(false);
  });

  it.each([
    ['a file outside out/', { files: [{ name: '../secret', size: 1, sha256: 'a'.repeat(64) }] }],
    ['two files with one name', { files: [1, 2].map(() => ({ name: 'x', size: 1, sha256: 'a'.repeat(64) })) }],
    ['finishing before starting', { started_at_ms: 10, finished_at_ms: 9 }],
    ['an unknown sandbox', { sandbox: 'vm' as never }],
  ])('rejects %s', (_name, change) => {
    expect(ResultSchema.safeParse(doneResult(donor, jobRef, change)).success).toBe(false);
  });
});
