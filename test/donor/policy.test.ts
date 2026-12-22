import { describe, expect, it } from 'vitest';
import { agentToolsFor, misfitReason, offerFrom, parsePolicy, type Policy } from '../../src/donor/index.ts';
import { JobSchema, NectaryError, type JobDraft } from '../../src/protocol/index.ts';
import { agentJob, commandJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const keys = new SeededRandom(83);
const project = newKeyPair(keys);
const stranger = newKeyPair(keys);
const IMAGE = `registry.example/tools@sha256:${'a'.repeat(64)}`;

function policy(overrides: Partial<Policy> = {}): Policy {
  return {
    projects: { [project.id]: { kinds: ['agent', 'command'], sandboxes: ['docker'] } },
    adapters: ['fake'],
    images: [IMAGE],
    resources: { cpu: 4, memory_mb: 8192, gpu: false },
    egress: ['registry.npmjs.org'],
    max_wall_s: 3600,
    max_out_bytes: 100_000_000,
    slots: 2,
    keep_idle_ms: 600_000,
    ...overrides,
  };
}

function agent(overrides: Partial<JobDraft> = {}) {
  return JobSchema.parse(agentJob(project, keys, overrides));
}

function command(overrides: Partial<JobDraft> = {}) {
  return JobSchema.parse(commandJob(project, keys, overrides));
}

describe('donor policy', () => {
  it('lets through a job that fits every rule', () => {
    expect(misfitReason(agent({ needs: { image: IMAGE, egress: ['registry.npmjs.org'], resources: { cpu: 4 } } }), policy())).toBeNull();
  });

  it('refuses a job from a project the donor has not accepted with policy_project', () => {
    expect(misfitReason(JobSchema.parse(agentJob(stranger, keys)), policy())).toBe('policy_project');
  });

  it('refuses a kind the project may not ask for with policy_kind', () => {
    const only = policy({ projects: { [project.id]: { kinds: ['agent'], sandboxes: ['docker'] } } });
    expect(misfitReason(command(), only)).toBe('policy_kind');
  });

  it('refuses an agent job naming no adapter the donor drives with policy_adapter', () => {
    expect(misfitReason(agent({ run: { kind: 'agent', instructions: 'x', adapters: ['other'] } }), policy())).toBe('policy_adapter');
  });

  it('refuses direct execution for a project not trusted with it with policy_sandbox', () => {
    expect(misfitReason(command({ needs: { sandbox: 'host' } }), policy())).toBe('policy_sandbox');
  });

  it('takes sandbox any when the project has at least one sandbox', () => {
    expect(misfitReason(command({ needs: { sandbox: 'any' } }), policy())).toBeNull();
  });

  it('refuses an image outside the policy with policy_image', () => {
    expect(misfitReason(command({ needs: { image: `other/img@sha256:${'b'.repeat(64)}` } }), policy())).toBe('policy_image');
  });

  it('refuses a host the donor does not open with policy_egress', () => {
    expect(misfitReason(command({ needs: { egress: ['evil.example'] } }), policy())).toBe('policy_egress');
    expect(misfitReason(command({ needs: { egress: ['evil.example'] } }), policy({ egress: 'any' }))).toBeNull();
  });

  it('refuses more cpu, memory or a gpu than the machine gives with policy_resources', () => {
    expect(misfitReason(command({ needs: { resources: { cpu: 8 } } }), policy())).toBe('policy_resources');
    expect(misfitReason(command({ needs: { resources: { memory_mb: 9000 } } }), policy())).toBe('policy_resources');
    expect(misfitReason(command({ needs: { resources: { gpu: true } } }), policy())).toBe('policy_resources');
  });

  it('refuses a wall time or an out/ size over the donor limits with policy_limits', () => {
    expect(misfitReason(command({ needs: { max_wall_s: 7200 } }), policy())).toBe('policy_limits');
    expect(misfitReason(command({ needs: { max_out_bytes: 200_000_000 } }), policy())).toBe('policy_limits');
  });

  it('offers what the policy allows, with the free slots and held jobs it is given', () => {
    expect(offerFrom(policy(), 1, ['f'.repeat(32)])).toEqual({
      kinds: ['agent', 'command'],
      adapters: ['fake'],
      paused: [],
      sandboxes: ['docker'],
      images: [IMAGE],
      resources: { cpu: 4, memory_mb: 8192, gpu: false },
      projects: [project.id],
      free_slots: 1,
      holding: ['f'.repeat(32)],
      egress: ['registry.npmjs.org'],
    });
    expect(offerFrom(policy(), -1, []).free_slots).toBe(0);
  });

  it('leaves a paused agent CLI out of the adapters it offers, and says why', () => {
    const pause = { adapter: 'fake', why: 'rate_limited' as const, until_ms: 1_000 };
    const offer = offerFrom(policy(), 1, [], [pause]);
    expect(offer.adapters).toEqual([]);
    expect(offer.paused).toEqual([pause]);
    expect(offer.kinds).toEqual(['agent', 'command']);
  });
});

describe('donor policy: what an agent may run', () => {
  const raw = (agent_tools: unknown) => ({
    projects: { [project.id]: { kinds: ['agent'], sandboxes: ['host'], agent_tools } },
    resources: { cpu: 1, memory_mb: 512 },
    max_wall_s: 60,
    max_out_bytes: 1000,
    slots: 1,
    keep_idle_ms: 0,
  });
  const problem = (agent_tools: unknown): string => {
    try {
      parsePolicy(raw(agent_tools));
    } catch (error) {
      if (error instanceof NectaryError) return `${error.code}: ${error.message}`;
      throw error;
    }
    return 'parsed';
  };

  it('reads the rules a project\'s agents may run, and gives them for that project\'s jobs only', () => {
    const parsed = parsePolicy(raw(['Bash(npm test:*)', 'Bash(make:*)', 'WebFetch']));
    expect(agentToolsFor(parsed, agent())).toEqual(['Bash(npm test:*)', 'Bash(make:*)', 'WebFetch']);
    expect(agentToolsFor(parsed, JobSchema.parse(agentJob(stranger, keys)))).toEqual([]);
    expect(agentToolsFor(policy(), agent())).toEqual([]);
  });

  it('refuses a rule with a comma, which the CLI would read as two rules, naming the field', () => {
    expect(problem(['Bash(make:*),Bash(*)'])).toMatch(/^bad_request: invalid policy\.projects\..+\.agent_tools\.0: /);
  });

  it('refuses rules that are not a tool name with an optional rule in parentheses', () => {
    for (const bad of ['', 'Bash(', 'Bash(a)(b)', '(make)', 'Bash(a\nb)', 7]) expect(problem([bad])).toMatch(/^bad_request: /);
    expect(problem('Bash(*)')).toMatch(/^bad_request: /);
  });
});
