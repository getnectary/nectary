import { describe, expect, it } from 'vitest';
import { adaptersFor, agentToolsFor, misfitReason, offerFrom, parsePolicy, sandboxFor, type Policy } from '../../src/donor/index.ts';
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
    agent_images: { fake: [IMAGE] },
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

  it('refuses a model that does not look like a name with policy_adapter, and takes the names providers use', () => {
    const asks = (model: string) => misfitReason(agent({ run: { kind: 'agent', instructions: 'x', adapters: ['fake'], model } }), policy());
    for (const model of ['--dangerously-skip-permissions', '-m', '', 'a b', 'a;b', 'a\n--x', '$(id)']) expect(asks(model)).toBe('policy_adapter');
    for (const model of ['claude-sonnet-5-6', 'sonnet[1m]', 'openai/gpt-5', 'kimi-k2:latest', 'claude-x@20270101']) expect(asks(model)).toBeNull();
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

  it('opens to a project the hosts lent to it, and to one job what its owner let that job alone have, and to no other', () => {
    const hosts = { egress: ['repo.example'] };
    const lent = policy({ projects: { [project.id]: { kinds: ['command'], sandboxes: ['docker'], egress: ['repo.example'] }, [stranger.id]: { kinds: ['command'], sandboxes: ['docker'] } } });
    expect(misfitReason(command({ needs: hosts }), lent)).toBeNull();
    expect(misfitReason(JobSchema.parse(commandJob(stranger, keys, { needs: hosts })), lent)).toBe('policy_egress');
    expect(offerFrom(lent, 1, [])).toMatchObject({ egress: ['registry.npmjs.org'], egress_for: { [project.id]: ['repo.example'] } });

    const job = command({ needs: hosts });
    const once = policy({ grants: { [job.job_id]: { project: project.id, egress: ['repo.example'] } } });
    expect(misfitReason(job, once)).toBeNull();
    expect(misfitReason(command({ needs: hosts }), once)).toBe('policy_egress');
    expect(misfitReason(job, policy({ grants: { [job.job_id]: { project: stranger.id, egress: ['repo.example'] } } }))).toBe('policy_egress');
    expect(offerFrom(once, 1, []).grants).toEqual({ [job.job_id]: { egress: ['repo.example'] } });
    expect(parsePolicy(JSON.parse(JSON.stringify(once))).grants).toEqual(once.grants);
  });

  it('takes a host only as the node takes one in an offer: one written another way would stop every claim', () => {
    for (const host of ['Registry.npmjs.org', '*.npmjs.org', 'registry.npmjs.org:443', 'https://registry.npmjs.org', '']) {
      expect(() => parsePolicy(policy({ egress: [host] })), host).toThrow(/a host, by its name alone/);
      expect(() => parsePolicy(policy({ projects: { [project.id]: { kinds: ['command'], sandboxes: ['docker'], egress: [host] } } })), host).toThrow(/a host, by its name alone/);
    }
    expect(parsePolicy(policy({ egress: ['registry.npmjs.org', '10.0.0.7', 'localhost'] })).egress).toEqual(['registry.npmjs.org', '10.0.0.7', 'localhost']);
  });

  it('lets one job name the image its owner let it, from a registry it pulls from, and no other job', () => {
    const guest = `docker.io/library/gradle@sha256:${'b'.repeat(64)}`;
    const job = command({ needs: { image: guest } });
    expect(misfitReason(job, policy())).toBe('policy_image');
    expect(misfitReason(job, policy({ grants: { [job.job_id]: { project: project.id, image: guest } } }))).toBeNull();
    expect(misfitReason(command({ needs: { image: guest } }), policy({ grants: { [job.job_id]: { project: project.id, image: guest } } }))).toBe('policy_image');
    const far = command({ needs: { image: `registry.example/other@sha256:${'c'.repeat(64)}` } });
    expect(misfitReason(far, policy({ grants: { [far.job_id]: { project: project.id, image: far.needs.image! } } }))).toBe('policy_image');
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
      agent_tools: { [project.id]: [] },
      setups_for: { [project.id]: [] },
      caches: [project.id],
      context: true,
      limits: { max_wall_s: policy().max_wall_s, max_out_bytes: policy().max_out_bytes },
    });
    expect(offerFrom(policy(), 1, [])).not.toHaveProperty('docker');
    expect(offerFrom(policy(), -1, []).free_slots).toBe(0);
    // The folders that jobs find again are of Docker, and of a donor whose owner did not say none.
    expect(offerFrom(parsePolicy({ ...policy(), job_cache_bytes: 0 }), 1, [])).not.toHaveProperty('caches');
    expect(() => parsePolicy({ ...policy(), job_cache_bytes: -1 })).toThrow();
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

describe('donor policy: what it tells of the machine', () => {
  const raw = (resources: Record<string, unknown>, slots = 1) => ({
    projects: { [project.id]: { kinds: ['command'], sandboxes: ['host'] } },
    resources: { cpu: 1, memory_mb: 512, ...resources },
    max_wall_s: 60,
    max_out_bytes: 1000,
    slots,
    keep_idle_ms: 0,
  });
  const card = { model: 'RTX 5090', memory_mb: 32_768 };

  it('offers the hardware its owner wrote, and nothing of what is left out', () => {
    expect(offerFrom(parsePolicy(raw({ arch: 'amd64', os: 'linux', gpus: [card] })), 1, []).resources).toEqual({ cpu: 1, memory_mb: 512, arch: 'amd64', os: 'linux', gpu: true, gpus: [card] });
    expect(offerFrom(parsePolicy(raw({})), 1, []).resources).toEqual({ cpu: 1, memory_mb: 512 });
  });

  it('refuses cards with more than one slot unless its owner lets jobs share them, and never tells of that', () => {
    expect(() => parsePolicy(raw({ gpus: [card] }, 2))).toThrow(/same card/);
    expect(offerFrom(parsePolicy(raw({ gpus: [card], share_gpus: true }, 2)), 1, []).resources).not.toHaveProperty('share_gpus');
  });

  it('refuses an architecture or a system it does not know, so a slip is not a donor no job finds', () => {
    expect(() => parsePolicy(raw({ arch: 'x86' }))).toThrow(/resources\.arch/);
    expect(() => parsePolicy(raw({ os: 'mac' }))).toThrow(/resources\.os/);
  });
});

describe('donor policy: a job that asks for hardware', () => {
  const card = { model: 'Big', memory_mb: 24_000 };
  const mac = policy({ projects: { [project.id]: { kinds: ['command'], sandboxes: ['docker', 'host'] } }, resources: { cpu: 4, memory_mb: 8192, arch: 'arm64', os: 'macos' } });
  const pc = policy({ resources: { cpu: 4, memory_mb: 8192, arch: 'amd64', os: 'linux', gpus: [card] } });
  const asks = (resources: Record<string, unknown>, sandbox: 'any' | 'host' | 'docker' = 'any') => command({ needs: { sandbox, resources } });

  it('is refused with policy_resources whatever the node matched, unless the policy has it', () => {
    for (const needs of [{ arch: 'amd64' }, { gpus: [{ memory_mb: 16_000 }] }, { gpu: true }]) {
      expect(misfitReason(asks(needs), pc)).toBeNull();
      expect(misfitReason(asks(needs), mac)).toBe('policy_resources');
    }
    expect(misfitReason(asks({ os: 'linux' }, 'host'), mac)).toBe('policy_resources');
  });

  it('that asks for a GPU runs on the machine itself where Docker cannot hand one over, and in Docker on Linux', () => {
    const cards = (os: 'linux' | 'macos' | undefined) => policy({ projects: { [project.id]: { kinds: ['command'], sandboxes: ['docker', 'host'] } }, resources: { cpu: 4, memory_mb: 8192, ...(os === undefined ? {} : { os }), gpus: [card] } });
    for (const needs of [{ gpu: true }, { gpus: [{}] }]) {
      expect([cards('macos'), cards('linux'), cards(undefined)].map((where) => sandboxFor(asks(needs), where))).toEqual(['host', 'docker', 'docker']);
      expect(misfitReason(asks(needs), cards('macos'))).toBeNull();
      // Only Docker will do for this job, and there it finds no card.
      expect(misfitReason(asks(needs, 'docker'), cards('macos'))).toBe('policy_resources');
    }
    expect(sandboxFor(asks({}), cards('macos'))).toBe('docker');
  });

  it('runs where its system is: linux in Docker, the machine\'s own outside', () => {
    expect([sandboxFor(asks({ os: 'linux' }), mac), sandboxFor(asks({ os: 'macos' }), mac), sandboxFor(asks({}), mac)]).toEqual(['docker', 'host', 'docker']);
  });
});

describe('donor policy: the models of each agent CLI', () => {
  const asks = (model?: string, adapters = ['fake']) => agent({ run: { kind: 'agent', instructions: 'x', adapters, ...(model === undefined ? {} : { model }) } });
  const two = { fake: [{ models: ['sonnet', 'haiku'] }, { env: 'deepseek.env', models: ['deepseek-pro'] }] };
  const out = (models: string[]) => ({ adapter: 'fake', models, why: 'rate_limited' as const, until_ms: 1_000 });

  it('refuses a model it does not list with policy_adapter, takes those it lists, and any for a CLI that lists none', () => {
    for (const rules of [policy({ models: { fake: ['sonnet', 'deepseek-pro'] } }), policy({ providers: two })]) {
      expect([asks(), asks('sonnet'), asks('deepseek-pro'), asks('opus')].map((job) => misfitReason(job, rules))).toEqual([null, null, null, 'policy_adapter']);
    }
    const spare = policy({ adapters: ['fake', 'spare'], agent_images: { fake: [IMAGE], spare: [IMAGE] }, models: { fake: 'sonnet' } });
    expect(misfitReason(asks('opus', ['fake', 'spare']), spare)).toBeNull();
    expect(adaptersFor(asks('opus', ['fake', 'spare']), spare)).toEqual(['spare']);
  });

  it('offers them, the default first: a name when there is one, as a node of before takes it, and a list when there are more', () => {
    expect(offerFrom(policy({ models: { fake: 'sonnet' } }), 1, []).models).toEqual({ fake: 'sonnet' });
    expect(offerFrom(policy({ models: { fake: ['sonnet'] } }), 1, []).models).toEqual({ fake: 'sonnet' });
    expect(offerFrom(policy({ providers: two }), 1, []).models).toEqual({ fake: ['sonnet', 'haiku', 'deepseek-pro'] });
    expect(offerFrom(policy(), 1, [])).not.toHaveProperty('models');
    // Nothing of where a provider's key is goes out.
    expect(JSON.stringify(offerFrom(policy({ providers: two }), 1, []))).not.toContain('env');
  });

  it('keeps on offer a CLI with one provider out, and leaves it out once all are', () => {
    const rules = policy({ providers: two });
    expect(offerFrom(rules, 1, [], [out(['deepseek-pro'])])).toMatchObject({ adapters: ['fake'], images: [IMAGE], paused: [out(['deepseek-pro'])] });
    expect(offerFrom(rules, 1, [], [out(['deepseek-pro']), out(['sonnet', 'haiku'])]).adapters).toEqual([]);
  });

  it('refuses a file that leaves open which provider a model is of, or names one the CLI could not take', () => {
    const problem = (more: Record<string, unknown>): string => {
      const { agent_images: _images, ...rules } = policy();
      try {
        parsePolicy({ ...rules, images: [], ...more });
      } catch (error) {
        return (error as Error).message;
      }
      return 'parsed';
    };
    expect(problem({ providers: two })).toBe('parsed');
    expect(problem({ models: { fake: 'sonnet' } })).toBe('parsed');
    expect(problem({ models: { fake: ['a', 'b', 'a'] } })).toMatch(/models\.fake: a is there twice/);
    expect(problem({ providers: { fake: [{ models: ['a'] }, { env: 'x', models: ['a'] }] } })).toMatch(/providers\.fake: a is there twice/);
    expect(problem({ providers: { fake: [{ models: ['a'] }, { models: ['b'] }] } })).toMatch(/only one may go without env/);
    expect(problem({ providers: two, models: { fake: 'a' } })).toMatch(/keep one of the two/);
    expect(problem({ providers: { fake: [{ env: 'x', models: Array.from({ length: 40 }, (_, n) => `a${n}`) }, { models: Array.from({ length: 40 }, (_, n) => `b${n}`) }] } })).toMatch(/64 models at most/);
    for (const name of ['--yolo', 'DeepSeek V4', '']) expect(problem({ models: { fake: [name] } })).toMatch(/^invalid policy\.models/);
  });
});

describe('donor policy: a job that asks for a Docker of its own', () => {
  const asking = <T extends { needs: object }>(job: T): T => ({ ...job, needs: { ...job.needs, docker: true } });
  const lent = (entry: Record<string, unknown>) => parsePolicy({ ...policy(), projects: { [project.id]: { kinds: ['agent', 'command'], sandboxes: ['docker'], ...entry } } });

  it('is refused with policy_sandbox unless the policy gives one to its project, whatever the node matched', () => {
    expect(misfitReason(asking(command()), policy())).toBe('policy_sandbox');
    expect(misfitReason(asking(command()), lent({ docker: false }))).toBe('policy_sandbox');
    expect(misfitReason(asking(command()), lent({ docker: true }))).toBeNull();
    expect(misfitReason(asking(agent()), lent({ docker: true }))).toBeNull();
    expect(misfitReason(command(), lent({ docker: true }))).toBeNull();
  });

  it('runs in Docker and never on the machine itself, where the donor has no daemon to give', () => {
    const both = lent({ docker: true, sandboxes: ['host', 'docker'] });
    expect(sandboxFor(asking(command({ needs: { sandbox: 'any' } })), both)).toBe('docker');
    expect(misfitReason(asking(command({ needs: { sandbox: 'host' } })), both)).toBe('policy_sandbox');
    expect(misfitReason(asking(command({ needs: { sandbox: 'any' } })), lent({ docker: true, sandboxes: ['host'] }))).toBe('policy_sandbox');
  });

  it('is offered for the projects given one in Docker, and for no other', () => {
    expect(offerFrom(lent({ docker: true }), 1, []).docker).toEqual([project.id]);
    expect(offerFrom(lent({ docker: true, sandboxes: ['host'] }), 1, [])).not.toHaveProperty('docker');
    expect(offerFrom(lent({ docker: false }), 1, [])).not.toHaveProperty('docker');
    expect(() => lent({ docker: 'yes' })).toThrow(/docker/);
  });
});

describe('donor policy: auto', () => {
  const OTHER = `alpine@sha256:${'b'.repeat(64)}`;
  const entry = { kinds: ['agent', 'command'], sandboxes: ['docker'] };
  const written = (more: Record<string, unknown> = {}, lent: Record<string, unknown> = entry) => parsePolicy({ ...policy(), projects: { [project.id]: lent }, ...more });
  const asking = <T extends { needs: object }>(job: T): T => ({ ...job, needs: { ...job.needs, docker: true } });
  const wide = () => asking(command({ needs: { image: OTHER, egress: ['example.org', 'registry.npmjs.org'], setup: 'apt-get install -y jq' } }));

  it('is off unless the policy says it, and then a job gets only what the entry of its project says', () => {
    for (const off of [written(), written({ auto: false })]) {
      expect(off.projects[project.id]).toEqual(entry);
      expect(misfitReason(wide(), off)).not.toBeNull();
      expect(misfitReason(command({ needs: { egress: ['example.org'] } }), off)).toBe('policy_egress');
      expect(misfitReason(command({ needs: { image: OTHER } }), off)).toBe('policy_image');
      expect(misfitReason(asking(command()), off)).toBe('policy_sandbox');
      expect(agentToolsFor(off, agent())).toEqual([]);
    }
    expect(() => written({ auto: 'yes' })).toThrow(/auto/);
  });

  it('gives every project the donor works for what its jobs ask for: image, setup, hosts, a Docker of its own, any command', () => {
    const other = newKeyPair(keys);
    const on = parsePolicy({ ...policy(), auto: true, projects: { [project.id]: entry, [other.id]: { kinds: ['command'], sandboxes: ['docker'], agent_tools: ['Bash(make:*)'] } } });
    expect(misfitReason(wide(), on)).toBeNull();
    expect(misfitReason(asking(agent({ needs: { egress: ['example.org'] } })), on)).toBeNull();
    expect(agentToolsFor(on, agent())).toEqual(['Bash']);
    expect(on.projects[other.id]!.agent_tools).toEqual(['Bash(make:*)', 'Bash']);
    expect(offerFrom(on, 1, [])).toMatchObject({
      any_image: [project.id, other.id],
      docker: [project.id, other.id],
      egress_for: { [project.id]: 'any', [other.id]: 'any' },
      setups_for: { [project.id]: 'any', [other.id]: 'any' },
      agent_tools: { [project.id]: ['Bash'] },
    });
  });

  it('leaves to its owner which projects, which kinds, whether on the machine itself, and what the machine has to give', () => {
    const on = written({ auto: true });
    expect(misfitReason(JobSchema.parse(commandJob(stranger, keys)), on)).toBe('policy_project');
    expect(misfitReason(command({ needs: { sandbox: 'host' } }), on)).toBe('policy_sandbox');
    expect(misfitReason(agent(), written({ auto: true }, { kinds: ['command'], sandboxes: ['docker'] }))).toBe('policy_kind');
    expect(misfitReason(command({ needs: { max_wall_s: 3601 } }), on)).toBe('policy_limits');
    expect(misfitReason(command({ needs: { resources: { cpu: 5 } } }), on)).toBe('policy_resources');
    expect(misfitReason(command({ needs: { image: `quay.io/some/tool@sha256:${'c'.repeat(64)}` } }), on)).toBe('policy_image');
    // A daemon is beside a container: a project on the machine itself alone gets none, auto or not.
    expect(offerFrom(written({ auto: true }, { kinds: ['command'], sandboxes: ['host'] }), 1, [])).not.toHaveProperty('docker');
  });
});
