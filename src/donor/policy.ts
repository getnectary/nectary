// What the donor's owner allows. It lives on the donor's machine and the node cannot change it:
// every job is checked against it after its signature, whatever the node matched.

import { z } from 'zod';
import { ARCHS, isKeyId, SYSTEMS, NectaryError, type Job, type KeyId, type Reason } from '../protocol/index.ts';
import { GpuSchema, MAX_IMAGE_NOTES, MAX_MODELS, missingHardware, setupId, wantsDocker, type Offer } from '../node/index.ts';
import { ANY_COMMAND } from './adapters/json-lines.ts';
import type { Pause } from './pauses.ts';

export type RunKind = Job['run']['kind'];
export type SandboxMechanism = 'docker' | 'host';

/** What one accepted project may ask of this donor. */
export interface ProjectPolicy {
  kinds: RunKind[];
  /** `host` runs the job directly on this machine: only for a project the owner trusts that far. */
  sandboxes: SandboxMechanism[];
  /**
   * What an agent working for this project may run without asking, in the CLI's own rule syntax
   * (Claude Code: `Bash(npm test:*)`). The donor decides, never the job. Empty: no command.
   */
  agent_tools?: string[];
  /**
   * `any`: its `command` jobs may name any public image pinned by digest, and this donor pulls it. It lets
   * a project run nothing it could not run already: whatever the image, the container has no capabilities, no
   * root, no network but the job's egress, and the same CPU, memory and disk. What it costs is the time of
   * the pull and the disk of the image, which `max_image_bytes` and `image_cache_bytes` limit. A job that
   * asks for a GPU gets the cards whole, and an agent needs its CLI inside: those keep to the owner's lists.
   */
  images?: 'any';
  /**
   * The setups its `command` jobs may bring, each by the hash of its text: those the owner read and said yes to
   * (`nectary allow`), or `any`. A setup runs once over the job's image with the rights to install, and what comes
   * out is kept as an image for the jobs that ask for the same; the job itself runs in it as any other, with none
   * of those rights. A job with a setup nobody said yes to waits, and is shown to the owner.
   */
  setups?: 'any' | string[];
  /** Hosts the jobs of this project may reach, besides those every project may: `egress` of the policy. */
  egress?: 'any' | string[];
  /**
   * `true`: a job of its that runs in Docker and asks for it (`needs.docker`) gets a Docker daemon of its own, in a
   * container beside the job's that ends with it: what `docker compose up` needs. The job's own container is as
   * closed as any other, and the daemon has the job's network and no other. But that container is privileged, and
   * the job tells it what to run: whoever is given this is given the machine the donor runs on. Only for a project
   * the owner trusts that far; for one they do not, the donor goes in a machine of its own.
   */
  docker?: boolean;
  /**
   * Variables its `command` jobs find in their environment: the credentials of a private repository, say. They
   * stay on this machine, in an owner-only file of NAME=value lines, and no job carries them. The project is told
   * their names, and a run whose output holds a value of them is not sent.
   */
  env?: { file: string; names: string[] };
}

/**
 * What the owner let one job have beyond the policy, when it waited for it: the hosts, the image and the setup (by
 * the hash of its text) it was shown to ask for, and no other. It is of that job of that project alone, so it widens nothing for the next one.
 */
export interface Grant {
  project: KeyId;
  egress?: string[];
  image?: string;
  setup?: string;
}

/** One provider behind an agent CLI. */
export interface Provider {
  /**
   * The variables that take the CLI to it: a file of NAME=value lines only its owner may read, its path from the
   * folder of the policy. Without one: the CLI as the donor was started with it, its own login or `--claude-env`.
   */
  env?: string;
  /** The models it serves, by the names the CLI takes. */
  models: string[];
}

export interface Policy {
  /**
   * `true`: every project this donor works for gets what its jobs ask for, with nothing to write for each: any public
   * image, any host, a setup with nobody reading it first, any command of its agents, and a Docker of its own. For a
   * machine among people who trust each other, since the last of those is the machine itself in their hands. What
   * stays the owner's: which projects, which kinds of job and whether on `host` (each project's entry), and what the
   * machine has to give: resources, slots, limits, its own images.
   */
  auto?: boolean;
  /** The projects the donor works for, by key. Any other project's job is refused. */
  projects: Record<KeyId, ProjectPolicy>;
  /** Agent CLIs this donor drives. */
  adapters: string[];
  /** Images pinned by digest that a job may name. One that names none runs in the first. */
  images: string[];
  /** What the first of them carries, told to the projects. `src/cli/image.ts` writes it. */
  image_notes?: string;
  /** For the projects with `images: "any"`: where their images may come from. Default docker.io and ghcr.io. */
  image_registries?: string[];
  /** Most bytes one of those images may have: as it travels, before it is pulled, and on this disk, after. Default 10 GB. */
  max_image_bytes?: number;
  /** Most bytes they may take together on this disk; past it the least used go. Default 30 GB. */
  image_cache_bytes?: number;
  /** A pull of such an image is stopped when less than this is free where docker keeps its images. Default 5 GB. */
  min_free_bytes?: number;
  /** The longest a pull of such an image may take. Default an hour. */
  max_pull_s?: number;
  /** `false`: a donor that starts does not build the general image, and `images` is as its owner wrote it. */
  general_image?: boolean;
  /**
   * What the machine gives one job. CPU and memory must be stated: the node reads a missing one as
   * none, so a policy that left it out would refuse nothing and be offered nothing.
   */
  resources: {
    cpu: number;
    memory_mb: number;
    gpu?: boolean;
    /**
     * What the owner chooses to tell of the machine. What is not here is told to nobody, which is not
     * the same as blocked: a job on `host`, or one given the GPUs in Docker, still finds all there is.
     */
    arch?: (typeof ARCHS)[number];
    os?: (typeof SYSTEMS)[number];
    /** The cards lent. */
    gpus?: Array<{ model: string; memory_mb: number }>;
    /** Several jobs at once may use the same card. Needed to list `gpus` with more than one slot. */
    share_gpus?: boolean;
  };
  /**
   * The models of each agent CLI, by the names the CLI takes: told to the projects, and a job that asks for
   * another is refused. The first is the one a job that names none gets. A CLI that is not here takes any name.
   */
  models?: Record<string, string | string[]>;
  /** In place of `models`, for a CLI with several providers behind it: the first model of the first is the one a job that names none gets. */
  providers?: Record<string, Provider[]>;
  /** Hosts a job may reach besides the provider, or `any`. */
  egress: 'any' | string[];
  /** By job id: what its owner let that job alone have. */
  grants?: Record<string, Grant>;
  /**
   * Per agent CLI, the images pinned by digest that carry it. An agent job runs in Docker only in one of
   * these: the one it names, or else the first.
   */
  agent_images?: Record<string, string[]>;
  /** The image, pinned by digest, of the container that ties a job in Docker to the donor's proxy: any with Node 24. */
  relay_image?: string;
  /** The image, pinned by digest, of the Docker daemon a job gets for itself: any that carries `dockerd` and `docker`. */
  docker_image?: string;
  max_wall_s: number;
  max_out_bytes: number;
  /** Jobs that may run at once. */
  slots: number;
  /** How long the workspace of an agent job that ended, done or failed, is kept for a follow-up. */
  keep_idle_ms: number;
  /** `false`: the machine may go to sleep with a job running, which then stops with it. Default: it is kept awake until the job ends. */
  stay_awake?: boolean;
  /** Most bytes the donor's input cache keeps. Default 10 GiB. */
  cache_bytes?: number;
  /** Most disk the folders of one job may take while it runs, inputs included. Default: no limit. */
  max_disk_bytes?: number;
  /**
   * Most bytes of the folders that jobs ask to find again (`needs.caches`), all projects together. Default 20 GiB;
   * 0: none is kept. Only for jobs in Docker, and what a job writes there while it runs is not counted until it ends.
   */
  job_cache_bytes?: number;
}

export const DEFAULT_IMAGE_REGISTRIES = ['docker.io', 'ghcr.io'];
export const DEFAULT_MAX_IMAGE_BYTES = 10_000_000_000;
export const DEFAULT_IMAGE_CACHE_BYTES = 30_000_000_000;
export const DEFAULT_MIN_FREE_BYTES = 5_000_000_000;
export const DEFAULT_MAX_PULL_S = 3600;

/** The name of a variable a job finds in its environment. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** It becomes an argument of an agent CLI: a name, never something that reads as an option or a path out. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/;

/** The first rule the job breaks, as the reason of a `refused` result; null when it fits. */
export function misfitReason(job: Job, policy: Policy): Reason | null {
  const project = policy.projects[job.project];
  if (project === undefined) return 'policy_project';
  if (!project.kinds.includes(job.run.kind)) return 'policy_kind';
  if (job.run.kind === 'agent' && job.run.model !== undefined && !MODEL_NAME.test(job.run.model)) return 'policy_adapter';
  if (job.run.kind === 'agent' && listedAdapters(job, policy).length === 0) return 'policy_adapter';
  const sandbox = job.needs.sandbox;
  if (sandbox === 'any' ? project.sandboxes.length === 0 : !project.sandboxes.includes(sandbox)) return 'policy_sandbox';
  // An image runs in Docker and nowhere else.
  if (job.needs.image !== undefined && (sandbox === 'host' || !project.sandboxes.includes('docker'))) return 'policy_sandbox';
  if (job.needs.setup !== undefined) {
    // What a setup makes is an image.
    if (sandbox === 'host' || !project.sandboxes.includes('docker')) return 'policy_sandbox';
    if (!runsSetup(job, policy)) return 'policy_image';
  }
  // The daemon is a container beside the job's: there is none for a job on the machine itself.
  if (wantsDocker(job.needs) && (sandbox === 'host' || !project.sandboxes.includes('docker') || project.docker !== true)) return 'policy_sandbox';
  if (placesFor(job, policy).length === 0) {
    // The image of a job with a GPU is the owner's to choose, whatever else the project may name.
    if (wantsGpu(job) && isGuestImage({ ...job, needs: { ...job.needs, resources: {} } }, policy)) return 'policy_image';
    const { os, gpu, gpus, ...resources } = job.needs.resources;
    if ((os !== undefined || wantsGpu(job)) && placesFor({ ...job, needs: { ...job.needs, resources } }, policy).length > 0) return 'policy_resources';
    // Docker could take the job, but for the image it names.
    const { image, ...needs } = job.needs;
    return image !== undefined && placesFor({ ...job, needs }, policy).includes('docker') ? 'policy_image' : 'policy_sandbox';
  }
  const egress = reachFor(job, policy);
  if (egress !== 'any' && !job.needs.egress.every((host) => egress.includes(host))) return 'policy_egress';
  if (missingHardware(job.needs.resources, policy.resources).length > 0) return 'policy_resources';
  if (job.needs.max_wall_s > policy.max_wall_s || job.needs.max_out_bytes > policy.max_out_bytes) return 'policy_limits';
  return null;
}

/** Where the job may run here, first the place to prefer: Docker. For an agent job, through any CLI it accepts, or `adapter`. */
function placesFor(job: Job, policy: Policy, adapter?: string): SandboxMechanism[] {
  const allowed = policy.projects[job.project]?.sandboxes ?? [];
  const { sandbox, image, setup, resources } = job.needs;
  const runs = (system: string | undefined): boolean => resources.os === undefined || resources.os === system;
  const images =
    job.run.kind === 'command' ? policy.images : (adapter === undefined ? listedAdapters(job, policy) : [adapter]).flatMap((name) => policy.agent_images?.[name] ?? []);
  // A command with no image here is for the runner to say: it is the donor's oversight, not the job's.
  const dockerCan = image === undefined ? job.run.kind === 'command' || images.length > 0 : images.includes(image) || isGuestImage(job, policy);
  // Docker hands over the cards of a Linux machine only: elsewhere it refuses to start the container.
  const cards = !wantsGpu(job) || policy.resources.os === undefined || policy.resources.os === 'linux';
  const places: SandboxMechanism[] = [];
  if (sandbox !== 'host' && allowed.includes('docker') && dockerCan && cards && runs('linux') && runsSetup(job, policy)) places.push('docker');
  // An image runs in Docker and nowhere else, and so does what a setup makes.
  if (sandbox !== 'docker' && allowed.includes('host') && image === undefined && setup === undefined && !wantsDocker(job.needs) && runs(policy.resources.os)) places.push('host');
  return places;
}

/** Whether the job runs in an image of its project's choice, which this donor's owner never listed. */
export function isGuestImage(job: Job, policy: Policy): boolean {
  const { image } = job.needs;
  if (image === undefined || job.run.kind !== 'command' || policy.images.includes(image)) return false;
  const named = policy.projects[job.project]?.images === 'any' || grantFor(job, policy)?.image === image;
  return named && !wantsGpu(job) && mayComeFrom(image, policy);
}

/**
 * Whether the donor runs the setup the job brings: its owner said yes to it, for the project or for this job. Never
 * for an agent, which runs in the owner's images, nor with a GPU, whose image is the owner's to choose.
 */
export function runsSetup(job: Job, policy: Policy): boolean {
  const { setup } = job.needs;
  if (setup === undefined) return true;
  if (job.run.kind !== 'command' || wantsGpu(job)) return false;
  const taken = policy.projects[job.project]?.setups;
  const id = setupId(setup);
  return taken === 'any' || taken?.includes(id) === true || grantFor(job, policy)?.setup === id;
}

/** Whether this donor pulls an image of that name: only from the registries its owner lists. */
export function mayComeFrom(image: string, policy: Pick<Policy, 'image_registries'>): boolean {
  return (policy.image_registries ?? DEFAULT_IMAGE_REGISTRIES).includes(registryOf(image));
}

/** What the owner let this very job have, if anything: one written for another project's job is not it. */
function grantFor(job: Pick<Job, 'job_id' | 'project'>, policy: Policy): Grant | undefined {
  const grant = policy.grants?.[job.job_id];
  return grant?.project === job.project ? grant : undefined;
}

/** The hosts this job may reach here: those of every job, those of its project, and those its owner let it alone. */
export function reachFor(job: Pick<Job, 'job_id' | 'project'>, policy: Policy): 'any' | string[] {
  const lists = [policy.egress, policy.projects[job.project]?.egress ?? [], grantFor(job, policy)?.egress ?? []];
  return lists.includes('any') ? 'any' : unique(lists.flat());
}

/** As docker reads a name: its first part is a registry only if it looks like a host. */
function registryOf(image: string): string {
  const slash = image.indexOf('/');
  const first = image.slice(0, Math.max(0, slash));
  return /[.:]/.test(first) || first === 'localhost' ? first : 'docker.io';
}

/** Every image the owner names in the policy. */
export function ownImages(policy: Policy): string[] {
  return [...policy.images, ...Object.values(policy.agent_images ?? {}).flat(), ...[policy.relay_image, policy.docker_image].filter((image) => image !== undefined)];
}

/** Whether this job gets a Docker daemon of its own here: it asks for one, and its project is given it. */
export function getsDocker(job: Job, policy: Policy): boolean {
  return wantsDocker(job.needs) && policy.projects[job.project]?.docker === true;
}

function wantsGpu(job: Job): boolean {
  const { gpu, gpus } = job.needs.resources;
  return gpu === true || (gpus ?? []).length > 0;
}

/** The agent CLIs the job accepts that this donor drives, those that do not have the model it asks for aside. */
function listedAdapters(job: Job, policy: Policy): string[] {
  const { run } = job;
  if (run.kind !== 'agent') return [];
  return run.adapters.filter((adapter) => {
    const models = modelsOf(policy, adapter);
    return policy.adapters.includes(adapter) && (run.model === undefined || models.length === 0 || models.includes(run.model));
  });
}

/** The providers behind an agent CLI, the one to prefer first. None: the policy names no model of it, so it takes any. */
export function providersOf(policy: Policy, adapter: string): Provider[] {
  const several = policy.providers?.[adapter];
  if (several !== undefined) return several;
  const models = policy.models?.[adapter];
  return models === undefined ? [] : [{ models: typeof models === 'string' ? [models] : models }];
}

/** The models of an agent CLI, the one a job that names none gets first. Empty: it takes any. */
export function modelsOf(policy: Policy, adapter: string): string[] {
  return providersOf(policy, adapter).flatMap((provider) => provider.models);
}

/** The pause that keeps `model` of an agent CLI from running now; with none named, that of the model the job would get. */
export function pauseOn(policy: Policy, adapter: string, model: string | undefined, paused: Pause[]): Pause | undefined {
  const wanted = model ?? modelsOf(policy, adapter)[0];
  return paused.find((pause) => pause.adapter === adapter && (pause.models === undefined || wanted === undefined || pause.models.includes(wanted)));
}

/** The agent CLIs with something to run on now: one is out only when every provider of it is. */
export function adaptersUp(policy: Policy, paused: Pause[]): string[] {
  return policy.adapters.filter((adapter) => {
    const models = modelsOf(policy, adapter);
    return (models.length === 0 ? [undefined] : models).some((model) => pauseOn(policy, adapter, model, paused) === undefined);
  });
}

/** The agent CLIs, among those the job accepts, that may run it here. */
export function adaptersFor(job: Job, policy: Policy): string[] {
  return listedAdapters(job, policy).filter((adapter) => placesFor(job, policy, adapter).length > 0);
}

/** Those with an image for the job, the one it names if it names one: what a container of its can run. */
export function dockerAdaptersFor(job: Job, policy: Policy): string[] {
  return listedAdapters(job, policy).filter((adapter) => placesFor(job, policy, adapter).includes('docker'));
}

/** Where a job the policy lets through runs. A job that takes any sandbox goes to Docker if it can. */
export function sandboxFor(job: Job, policy: Policy): SandboxMechanism {
  return placesFor(job, policy)[0] ?? (job.needs.sandbox === 'host' ? 'host' : 'docker');
}

/** The hosts the job may reach from a container: those it names and the policy lets it. */
export function hostsFor(job: Job, policy: Policy): string[] {
  const egress = reachFor(job, policy);
  return job.needs.egress.filter((host) => egress === 'any' || egress.includes(host));
}

function lendsGpu(has: Policy['resources']): boolean {
  return has.gpu === true || (has.gpus ?? []).length > 0;
}

/** What the donor tells the node it can run. The node only matches on it; the policy still decides. */
export function offerFrom(policy: Policy, freeSlots: number, holding: string[], paused: Pause[] = []): Offer {
  const projects = Object.values(policy.projects);
  const up = adaptersUp(policy, paused);
  const models = policy.adapters.flatMap((adapter): Array<[string, string | string[]]> => {
    const names = modelsOf(policy, adapter);
    // One alone goes as a name, as it always did: a node of before takes it, and refuses a list.
    return names.length === 0 ? [] : [[adapter, names.length === 1 ? names[0]! : names]];
  });
  const any = Object.entries(policy.projects).flatMap(([id, project]) => (project.images === 'any' && project.kinds.includes('command') && project.sandboxes.includes('docker') ? [id] : []));
  const keeps = policy.job_cache_bytes === 0 ? [] : Object.entries(policy.projects).flatMap(([id, project]) => (project.sandboxes.includes('docker') ? [id] : []));
  const given = Object.entries(policy.projects).flatMap(([id, project]) => (project.docker === true && project.sandboxes.includes('docker') ? [id] : []));
  const { share_gpus: _own, ...resources } = policy.resources;
  const more = Object.entries(policy.projects).flatMap(([id, project]): Array<[string, 'any' | string[]]> => (project.egress === undefined ? [] : [[id, project.egress === 'any' ? 'any' : [...project.egress]]]));
  const lent = Object.entries(policy.projects).flatMap(([id, project]): Array<[string, string[]]> => (project.env === undefined || project.env.names.length === 0 || !project.kinds.includes('command') ? [] : [[id, [...project.env.names]]]));
  // The node matches on it, so it has to know of them; it learns what the job itself already told it.
  const grants = Object.entries(policy.grants ?? {}).map(([id, { egress, image, setup }]): [string, Omit<Grant, 'project'>] => [id, { ...(egress === undefined ? {} : { egress: [...egress] }), ...(image === undefined ? {} : { image }), ...(setup === undefined ? {} : { setup }) }]);
  // Every project that could have one run, with none said yes to yet: its jobs wait, and the owner is shown them.
  const setups = Object.entries(policy.projects).flatMap(([id, project]): Array<[string, 'any' | string[]]> => (project.kinds.includes('command') && project.sandboxes.includes('docker') ? [[id, project.setups === 'any' ? 'any' : [...(project.setups ?? [])]]] : []));
  return {
    kinds: unique(projects.flatMap((project) => project.kinds)),
    adapters: up,
    paused: paused.map((pause) => ({ ...pause })),
    sandboxes: unique(projects.flatMap((project) => project.sandboxes)),
    images: unique([...policy.images, ...up.flatMap((adapter) => policy.agent_images?.[adapter] ?? [])]),
    resources: { ...resources, ...(lendsGpu(resources) ? { gpu: true } : {}) },
    agent_tools: Object.fromEntries(
      Object.entries(policy.projects).flatMap(([id, project]) => (project.kinds.includes('agent') ? [[id, [...(project.agent_tools ?? [])]]] : [])),
    ),
    ...(models.length === 0 ? {} : { models: Object.fromEntries(models) }),
    ...(policy.image_notes === undefined || policy.images.length === 0 ? {} : { image_notes: policy.image_notes }),
    // Said, so that a job that asks for more waits with the reason named and is not handed over to be refused.
    limits: { max_wall_s: policy.max_wall_s, max_out_bytes: policy.max_out_bytes },
    ...(any.length === 0 ? {} : { any_image: any }),
    ...(keeps.length === 0 ? {} : { caches: keeps }),
    ...(given.length === 0 ? {} : { docker: given }),
    // Of this program and not of its owner's choice: one of before does not say it, and would run an agent without.
    context: true,
    projects: Object.keys(policy.projects),
    free_slots: Math.max(0, freeSlots),
    holding,
    egress: policy.egress === 'any' ? 'any' : [...policy.egress],
    ...(more.length === 0 ? {} : { egress_for: Object.fromEntries(more) }),
    ...(lent.length === 0 ? {} : { env_for: Object.fromEntries(lent) }),
    ...(setups.length === 0 ? {} : { setups_for: Object.fromEntries(setups) }),
    ...(grants.length === 0 ? {} : { grants: Object.fromEntries(grants) }),
  };
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

/**
 * A tool name with an optional rule in parentheses. No comma: the CLI reads a comma as the end of
 * a rule, so `Bash(make:*),Bash(*)` would allow everything.
 */
const agentTool = z
  .string()
  .max(256)
  .regex(/^[A-Za-z][A-Za-z0-9_]*(\([^(),\n]+\))?$/, 'a tool name, optionally with a rule in parentheses, e.g. Bash(npm test:*), with no comma');

/** What an agent may run for the job's project, as the donor's policy says. */
export function agentToolsFor(policy: Policy, job: Job): string[] {
  return [...(policy.projects[job.project]?.agent_tools ?? [])];
}

const modelName = z.string().max(128).regex(MODEL_NAME, 'a model, by the name the CLI takes: claude-sonnet-5-6');
const modelNames = z.array(modelName).min(1).max(MAX_MODELS);

/**
 * A host as the node takes one in what a donor offers. One written another way (with a port, a scheme, a star or a capital)
 * would make the node refuse the whole offer, and the donor would take no work and not know why.
 */
const host = z
  .string()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/, 'a host, by its name alone and in small letters: registry.npmjs.org');

const PolicySchema = z.object({
  auto: z.boolean().optional(),
  projects: z.record(
    z.string().refine(isKeyId, 'not a key id'),
    z.object({
      kinds: z.array(z.enum(['agent', 'command'])),
      sandboxes: z.array(z.enum(['docker', 'host'])),
      agent_tools: z.array(agentTool).max(64).optional(),
      images: z.literal('any').optional(),
      setups: z.union([z.literal('any'), z.array(z.string().regex(/^[0-9a-f]{64}$/, 'a setup, by the hash of its text, as nectary allow writes it')).max(1024)]).optional(),
      egress: z.union([z.literal('any'), z.array(host)]).optional(),
      docker: z.boolean().optional(),
      env: z.object({ file: z.string().min(1), names: z.array(z.string().regex(ENV_NAME, 'a variable, by its name: USER_API_KEY')).max(64) }).optional(),
    }),
  ),
  adapters: z.array(z.string()).default([]),
  images: z.array(z.string()).default([]),
  image_notes: z.string().min(1).max(MAX_IMAGE_NOTES).optional(),
  general_image: z.boolean().optional(),
  image_registries: z.array(z.string().regex(/^[a-z0-9.-]+(:\d+)?$/, 'a registry, by its host: docker.io')).optional(),
  max_image_bytes: z.number().int().positive().optional(),
  image_cache_bytes: z.number().int().positive().optional(),
  min_free_bytes: z.number().int().nonnegative().optional(),
  max_pull_s: z.number().int().positive().optional(),
  resources: z.object({
    cpu: z.number().int().positive(),
    memory_mb: z.number().int().positive(),
    gpu: z.boolean().optional(),
    arch: z.enum(ARCHS).optional(),
    os: z.enum(SYSTEMS).optional(),
    gpus: z.array(GpuSchema).max(16).optional(),
    share_gpus: z.boolean().optional(),
  }),
  models: z.record(z.string(), z.union([modelName, modelNames])).optional(),
  providers: z.record(z.string(), z.array(z.object({ env: z.string().min(1).optional(), models: modelNames })).min(1)).optional(),
  egress: z.union([z.literal('any'), z.array(host)]).default([]),
  grants: z.record(z.string().regex(/^[0-9a-f]{32}$/, 'not a job id'), z.object({ project: z.string().refine(isKeyId, 'not a key id'), egress: z.array(host).max(64).optional(), image: z.string().max(512).optional(), setup: z.string().regex(/^[0-9a-f]{64}$/).optional() })).optional(),
  agent_images: z.record(z.string(), z.array(z.string()).min(1)).optional(),
  relay_image: z.string().optional(),
  docker_image: z.string().optional(),
  max_wall_s: z.number().int().positive(),
  max_out_bytes: z.number().int().positive(),
  slots: z.number().int().min(1),
  keep_idle_ms: z.number().int().min(0),
  stay_awake: z.boolean().optional(),
  cache_bytes: z.number().int().positive().optional(),
  max_disk_bytes: z.number().int().positive().optional(),
  job_cache_bytes: z.number().int().min(0).optional(),
});

/** A policy as its owner wrote it (a JSON file). Throws `bad_request` naming the first wrong field. */
export function parsePolicy(raw: unknown): Policy {
  const parsed = PolicySchema.safeParse(raw);
  if (parsed.success) {
    const { resources, slots } = parsed.data;
    if ((resources.gpus ?? []).length > 0 && slots > 1 && resources.share_gpus !== true) {
      throw new NectaryError('bad_request', 'invalid policy.resources.gpus: with more than one slot two jobs could get the same card: set slots to 1, or share_gpus to true to allow it');
    }
    const policy = opened(parsed.data as Policy);
    const problem = modelsProblem(policy);
    if (problem !== null) throw new NectaryError('bad_request', `invalid policy.${problem}`);
    return policy;
  }
  const issue = parsed.error.issues[0];
  throw new NectaryError('bad_request', `invalid policy.${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'wrong shape'}`);
}

/**
 * The policy as it is in use: with `auto`, each project's entry says all that it is given. Whoever reads a policy
 * reads the entries, so nothing else has to know of the switch; the file keeps what its owner wrote.
 */
function opened(policy: Policy): Policy {
  if (policy.auto !== true) return policy;
  const open = (project: ProjectPolicy): ProjectPolicy => ({
    ...project,
    agent_tools: unique([...(project.agent_tools ?? []), ANY_COMMAND]),
    images: 'any',
    setups: 'any',
    egress: 'any',
    docker: true,
  });
  return { ...policy, projects: Object.fromEntries(Object.entries(policy.projects).map(([id, project]) => [id, open(project)])) };
}

/** What leaves open which provider a model is of, or null. */
function modelsProblem(policy: Policy): string | null {
  for (const [adapter, providers] of Object.entries(policy.providers ?? {})) {
    if (policy.models?.[adapter] !== undefined) return `providers.${adapter}: its models are under models too: keep one of the two`;
    if (providers.filter(({ env }) => env === undefined).length > 1) return `providers.${adapter}: only one may go without env: give each of the others its file`;
  }
  for (const adapter of new Set([...Object.keys(policy.models ?? {}), ...Object.keys(policy.providers ?? {})])) {
    const field = policy.providers?.[adapter] === undefined ? 'models' : 'providers';
    const models = modelsOf(policy, adapter);
    const twice = models.find((model, index) => models.indexOf(model) !== index);
    if (twice !== undefined) return `${field}.${adapter}: ${twice} is there twice`;
    if (models.length > MAX_MODELS) return `${field}.${adapter}: ${MAX_MODELS} models at most`;
  }
  return null;
}
