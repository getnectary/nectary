// What the donor's owner allows. It lives on the donor's machine and the node cannot change it:
// every job is checked against it after its signature, whatever the node matched.

import { z } from 'zod';
import { isKeyId, NectaryError, type Job, type KeyId, type Reason } from '../protocol/index.ts';
import type { Offer } from '../node/index.ts';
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
}

export interface Policy {
  /** The projects the donor works for, by key. Any other project's job is refused. */
  projects: Record<KeyId, ProjectPolicy>;
  /** Agent CLIs this donor drives. */
  adapters: string[];
  /** Images pinned by digest that a job may name. One that names none runs in the first. */
  images: string[];
  /**
   * What the machine gives one job. CPU and memory must be stated: the node reads a missing one as
   * none, so a policy that left it out would refuse nothing and be offered nothing.
   */
  resources: { cpu: number; memory_mb: number; gpu?: boolean };
  /** Hosts a job may reach besides the provider, or `any`. */
  egress: 'any' | string[];
  max_wall_s: number;
  max_out_bytes: number;
  /** Jobs that may run at once. */
  slots: number;
  /** How long the workspace of a done agent job is kept for a follow-up. */
  keep_idle_ms: number;
  /** Most bytes the donor's input cache keeps. Default 10 GiB. */
  cache_bytes?: number;
}

/** The first rule the job breaks, as the reason of a `refused` result; null when it fits. */
export function misfitReason(job: Job, policy: Policy): Reason | null {
  const project = policy.projects[job.project];
  if (project === undefined) return 'policy_project';
  if (!project.kinds.includes(job.run.kind)) return 'policy_kind';
  if (job.run.kind === 'agent' && !job.run.adapters.some((adapter) => policy.adapters.includes(adapter))) {
    return 'policy_adapter';
  }
  const sandbox = job.needs.sandbox;
  if (sandbox === 'any' ? project.sandboxes.length === 0 : !project.sandboxes.includes(sandbox)) return 'policy_sandbox';
  // An image runs in Docker and nowhere else.
  if (job.needs.image !== undefined && (sandbox === 'host' || !project.sandboxes.includes('docker'))) return 'policy_sandbox';
  if (job.needs.image !== undefined && !policy.images.includes(job.needs.image)) return 'policy_image';
  const egress = policy.egress;
  if (egress !== 'any' && !job.needs.egress.every((host) => egress.includes(host))) return 'policy_egress';
  if (!resourcesFit(job.needs.resources, policy.resources)) return 'policy_resources';
  if (job.needs.max_wall_s > policy.max_wall_s || job.needs.max_out_bytes > policy.max_out_bytes) return 'policy_limits';
  return null;
}

/**
 * Where a job the policy lets through runs. A job that takes any sandbox goes to Docker if its
 * project may use it, except an agent's: this donor drives agent CLIs on its own machine only.
 */
export function sandboxFor(job: Job, policy: Policy): SandboxMechanism {
  if (job.needs.sandbox !== 'any') return job.needs.sandbox;
  if (job.needs.image !== undefined) return 'docker';
  const allowed = policy.projects[job.project]?.sandboxes ?? [];
  const preferred = job.run.kind === 'agent' ? 'host' : 'docker';
  if (allowed.includes(preferred)) return preferred;
  return preferred === 'host' ? 'docker' : 'host';
}

function resourcesFit(needs: Job['needs']['resources'], has: Policy['resources']): boolean {
  if (needs.cpu !== undefined && needs.cpu > has.cpu) return false;
  if (needs.memory_mb !== undefined && needs.memory_mb > has.memory_mb) return false;
  return !(needs.gpu === true && has.gpu !== true);
}

/** What the donor tells the node it can run. The node only matches on it; the policy still decides. */
export function offerFrom(policy: Policy, freeSlots: number, holding: string[], paused: Pause[] = []): Offer {
  const projects = Object.values(policy.projects);
  const out = new Set(paused.map((pause) => pause.adapter));
  return {
    kinds: unique(projects.flatMap((project) => project.kinds)),
    adapters: policy.adapters.filter((adapter) => !out.has(adapter)),
    paused: paused.map((pause) => ({ ...pause })),
    sandboxes: unique(projects.flatMap((project) => project.sandboxes)),
    images: [...policy.images],
    resources: { ...policy.resources },
    projects: Object.keys(policy.projects),
    free_slots: Math.max(0, freeSlots),
    holding,
    egress: policy.egress === 'any' ? 'any' : [...policy.egress],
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

const PolicySchema = z.object({
  projects: z.record(
    z.string().refine(isKeyId, 'not a key id'),
    z.object({
      kinds: z.array(z.enum(['agent', 'command'])),
      sandboxes: z.array(z.enum(['docker', 'host'])),
      agent_tools: z.array(agentTool).max(64).optional(),
    }),
  ),
  adapters: z.array(z.string()).default([]),
  images: z.array(z.string()).default([]),
  resources: z.object({ cpu: z.number().int().positive(), memory_mb: z.number().int().positive(), gpu: z.boolean().optional() }),
  egress: z.union([z.literal('any'), z.array(z.string())]).default([]),
  max_wall_s: z.number().int().positive(),
  max_out_bytes: z.number().int().positive(),
  slots: z.number().int().min(1),
  keep_idle_ms: z.number().int().min(0),
  cache_bytes: z.number().int().positive().optional(),
});

/** A policy as its owner wrote it (a JSON file). Throws `bad_request` naming the first wrong field. */
export function parsePolicy(raw: unknown): Policy {
  const parsed = PolicySchema.safeParse(raw);
  if (parsed.success) return parsed.data as Policy;
  const issue = parsed.error.issues[0];
  throw new NectaryError('bad_request', `invalid policy.${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'wrong shape'}`);
}
