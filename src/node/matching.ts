// Whether a donor can run a job, and if not, why. The same answer serves claim (which job to hand
// out) and status (why a queued job still waits), so the two can never disagree.

import { sha256Hex, utf8, type KeyId } from '../protocol/index.ts';
import type { Admission } from './admission.ts';
import { jobPayload } from './lifecycle.ts';
import type { DonorRecord, JobRecord, Store } from './store.ts';
import { readResult, type JobView } from './view.ts';
import type { CheckedOffer } from './wire.ts';

/** A reason the donor can never run the job as long as its offer stays the same. */
export type MisfitReason =
  | 'denied_by_job'
  | 'project_not_accepted'
  | 'kind_not_offered'
  | 'no_such_adapter'
  | 'sandbox_not_offered'
  | 'no_such_image'
  | 'setup_not_allowed'
  | 'docker_not_given'
  | 'not_enough_resources'
  | 'over_limits'
  | 'host_not_allowed';

/**
 * Why a known donor has not taken a queued job. After the misfits:
 * `adapter_paused`: it has an agent CLI the job asks for, but left it out for now (rate limited,
 * not logged in), or gave the job back because the model it asks for is: it may take the job later;
 * `refused_before`: it refused this job, and would again;
 * `offline`: not heard from for a lease period;
 * `busy`: its last claim had no free slot;
 * `ready`: nothing stops it: it takes the job at its next claim, unless older jobs come first.
 */
export type WaitReason = MisfitReason | 'adapter_paused' | 'refused_before' | 'offline' | 'busy' | 'ready';

export interface DonorWait {
  donor: KeyId;
  reason: WaitReason;
  /** With `not_enough_resources`: what this donor does not have, in words. */
  missing?: string[];
  /** With `over_limits`: each limit of the donor the job asks more than. */
  over?: Over[];
  /** With `refused_before`: the reason of the donor's refusal, as its result says it. */
  refused?: string;
  /** The donor's last claim or heartbeat: how long an `offline` one has been gone. */
  last_seen_ms: number;
}

/** A limit of a donor that a job asks more than: seconds of `max_wall_s`, bytes of `max_out_bytes`. */
export interface Over {
  need: 'max_wall_s' | 'max_out_bytes';
  asked: number;
  most: number;
}

export interface Waiting {
  /** Known donors that could ever run the job: those only offline, busy or ready. */
  runnable_by: number;
  donors: DonorWait[];
  /** Until then only this donor gets the job: it had it, went silent, and may still hold the work. */
  kept_for?: KeptFor;
}

export interface KeptFor {
  donor: KeyId;
  until_ms: number;
}

/** The wait for a donor that went silent, in lease periods: at least, and at most. */
export const KEPT_LEASES = { min: 2, max: 10 } as const;

/**
 * Whom a job back in the queue is kept for, or null when any donor may take it. A lease ends after
 * one silent minute, which a network does often, and the donor then still has the work: handed on at
 * once, the job runs twice. So it waits for as long as the work had been going, within `KEPT_LEASES`:
 * the wait never costs much more than starting again would. Read from the timeline alone, so a node
 * that restarts knows it too.
 */
export function keptFor(store: Store, job: JobRecord, nowMs: number, leaseMs: number, admission: Admission): KeptFor | null {
  const last = job.timeline.at(-1);
  if (job.state !== 'queued' || last?.event !== 'lease_expired_retry') return null;
  const claimed_ms = job.timeline.findLast((entry) => entry.event === 'claim')?.at_ms ?? last.at_ms;
  const until_ms = last.at_ms + Math.min(KEPT_LEASES.max * leaseMs, Math.max(KEPT_LEASES.min * leaseMs, last.at_ms - claimed_ms));
  if (nowMs >= until_ms) return null;
  const lease = store.listLeases(job.project, job.job_id).reduce<{ donor: KeyId; attempt: number } | null>((best, one) => (best === null || one.attempt > best.attempt ? one : best), null);
  if (lease === null || !admission.donor(lease.donor)) return null;
  // Back, and no longer able to take it: nobody is kept waiting for it.
  const known = store.getDonor(lease.donor);
  if (known === null || misfit(jobPayload(job), lease.donor, known.offer) !== null) return null;
  return { donor: lease.donor, until_ms };
}

/** The first of the job's requirements this donor's offer does not meet, or null when it fits. */
export function misfit(job: JobView, donor: KeyId, offer: CheckedOffer): MisfitReason | null {
  if (job.donors.deny.includes(donor)) return 'denied_by_job';
  // A donor the job was not sealed for could only refuse it, and use up an attempt.
  if (!job.sealed_for.includes(donor)) return 'denied_by_job';
  if (job.donors.allow.length > 0 && !job.donors.allow.includes(donor)) return 'denied_by_job';
  if (!offer.projects.includes(job.project)) return 'project_not_accepted';
  if (!offer.kinds.includes(job.run.kind)) return 'kind_not_offered';
  if (job.run.kind === 'agent' && !job.run.adapters.some((adapter) => offer.adapters.includes(adapter))) {
    return 'no_such_adapter';
  }
  const { sandbox, image, setup, resources, egress } = job.needs;
  if (sandbox === 'any' ? offer.sandboxes.length === 0 : !offer.sandboxes.includes(sandbox)) return 'sandbox_not_offered';
  // A setup makes an image, and an image runs in Docker and nowhere else.
  if (setup !== undefined && (sandbox === 'host' || !offer.sandboxes.includes('docker'))) return 'sandbox_not_offered';
  if (image !== undefined && !offer.images.includes(image) && !mayNameAny(job, offer)) return 'no_such_image';
  if (setup !== undefined && !runsSetup(job, offer)) return 'setup_not_allowed';
  // The daemon is a container beside the job's: there is none for a job on the machine itself.
  if (wantsDocker(job.needs) && (sandbox === 'host' || !offer.sandboxes.includes('docker'))) return 'sandbox_not_offered';
  if (wantsDocker(job.needs) && offer.docker?.includes(job.project) !== true) return 'docker_not_given';
  if (missingFor(job, offer).length > 0) return 'not_enough_resources';
  if (overLimits(job, offer).length > 0) return 'over_limits';
  const reach = reachOf(offer, job.project, job.job_id);
  if (reach !== 'any' && !egress.every((host) => reach.includes(host))) return 'host_not_allowed';
  return null;
}

/** The donor takes any public image for this project's commands, or the one it let this job name; never for a job with a GPU. */
function mayNameAny(job: JobView, offer: CheckedOffer): boolean {
  const { gpu, gpus } = job.needs.resources;
  if (job.run.kind !== 'command' || gpu === true || (gpus ?? []).length > 0) return false;
  return offer.any_image?.includes(job.project) === true || offer.grants?.[job.job_id]?.image === job.needs.image;
}

/**
 * Whether the job asks for a Docker daemon of its own (`needs.docker`). Read from what the job says and not from its
 * type: a job made by a program that knows nothing of it says nothing, and asks for none.
 */
export function wantsDocker(needs: object): boolean {
  return 'docker' in needs && needs.docker === true;
}

/** What a setup is known by, to a donor's policy and to the node that matches on it: the hash of its text. */
export function setupId(setup: string): string {
  return sha256Hex(utf8(setup));
}

/** The donor runs the setups of this project, all of them or this one, or let this job have its own; never for a job with a GPU. */
function runsSetup(job: JobView, offer: CheckedOffer): boolean {
  const { setup, resources } = job.needs;
  if (setup === undefined) return true;
  if (job.run.kind !== 'command' || resources.gpu === true || (resources.gpus ?? []).length > 0) return false;
  const taken = offer.setups_for?.[job.project];
  const id = setupId(setup);
  return taken === 'any' || taken?.includes(id) === true || offer.grants?.[job.job_id]?.setup === id;
}

/** Whether the donor runs setups for that project, and which: `ask` when its owner is shown each new one first. */
export function setupsOf(offer: CheckedOffer, project: KeyId): 'any' | 'ask' | null {
  const taken = offer.setups_for?.[project];
  return taken === undefined ? null : taken === 'any' ? 'any' : 'ask';
}

/** The hosts a job of that project may reach from the donor; with `job`, those its owner let that job alone too. */
export function reachOf(offer: CheckedOffer, project: KeyId, job?: string): 'any' | string[] {
  const lists = [offer.egress, offer.egress_for?.[project] ?? [], (job === undefined ? undefined : offer.grants?.[job]?.egress) ?? []];
  return lists.includes('any') ? 'any' : [...new Set(lists.flat())];
}

/** What a queued job asks of a donor that works for its project, and the donor does not give: hosts, an image, a setup. */
export interface Ask {
  job_id: string;
  project: KeyId;
  /** Hosts the job needs and may not reach from there. */
  hosts: string[];
  /** The image it names, when the donor has it not and does not let the project name its own. */
  image?: string;
  /** Its setup, whole, when the donor's owner has not said yes to it: the owner reads it before. */
  setup?: string;
}

/**
 * Whether its hosts, its image and its setup are all that keep the job from that donor, and which: what its owner could
 * let it have. A job the donor could not run even so is not asked of it: it would wait all the same.
 */
export function askOf(job: JobView, donor: KeyId, offer: CheckedOffer): Ask | null {
  const reason = misfit(job, donor, offer);
  if (reason !== 'no_such_image' && reason !== 'host_not_allowed' && reason !== 'setup_not_allowed') return null;
  const { image, setup, egress } = job.needs;
  // A donor that says nothing of setups for the project is one of before, or lends it no Docker: nothing its owner could say yes to.
  if (setup !== undefined && offer.setups_for?.[job.project] === undefined) return null;
  const given = { ...offer, grants: { ...offer.grants, [job.job_id]: { egress, ...(image === undefined ? {} : { image }), ...(setup === undefined ? {} : { setup: setupId(setup) }) } } };
  if (misfit(job, donor, given) !== null) return null;
  const reach = reachOf(offer, job.project, job.job_id);
  const hosts = reach === 'any' ? [] : egress.filter((host) => !reach.includes(host));
  const named = image !== undefined && !offer.images.includes(image) && !mayNameAny(job, offer);
  return { job_id: job.job_id, project: job.project, hosts, ...(named ? { image } : {}), ...(setup !== undefined && !runsSetup(job, offer) ? { setup } : {}) };
}

type Needed = JobView['needs']['resources'];
type Has = CheckedOffer['resources'];

/** What the job needs of a machine and this one does not have, in words; the system aside, which goes by where the job runs. */
export function missingHardware(needs: Needed, has: Has): string[] {
  const missing: string[] = [];
  if (needs.cpu !== undefined && needs.cpu > (has.cpu ?? 0)) missing.push(`${needs.cpu} CPUs`);
  if (needs.memory_mb !== undefined && needs.memory_mb > (has.memory_mb ?? 0)) missing.push(`${needs.memory_mb} MB of memory`);
  if (needs.gpu === true && has.gpu !== true && (has.gpus ?? []).length === 0) missing.push('a GPU');
  if (needs.arch !== undefined && needs.arch !== has.arch) missing.push(`an ${needs.arch} machine`);
  const free = [...(has.gpus ?? [])].sort((a, b) => a.memory_mb - b.memory_mb);
  // The pickiest first, each on the smallest card that will do, so none takes what only another can use.
  const wanted = [...(needs.gpus ?? [])].sort((a, b) => Number(b.model !== undefined) - Number(a.model !== undefined) || (b.memory_mb ?? 0) - (a.memory_mb ?? 0));
  for (const card of wanted) {
    const at = free.findIndex((own) => (card.model === undefined || own.model.toLowerCase() === card.model.toLowerCase()) && own.memory_mb >= (card.memory_mb ?? 0));
    if (at >= 0) free.splice(at, 1);
    else missing.push(`a GPU${card.model === undefined ? '' : ` ${card.model}`}${card.memory_mb === undefined ? '' : ` with ${card.memory_mb} MB`}`);
  }
  return missing;
}

function missingFor(job: JobView, offer: CheckedOffer): string[] {
  const { sandbox, image, resources } = job.needs;
  const missing = missingHardware(resources, offer.resources);
  const inDocker = sandbox !== 'host' && offer.sandboxes.includes('docker') && resources.os === 'linux';
  const onHost = sandbox !== 'docker' && offer.sandboxes.includes('host') && image === undefined && resources.os === offer.resources.os;
  if (resources.os !== undefined && !inDocker && !onHost) missing.push(resources.os);
  return missing;
}

/** The limits of the donor that the job asks more than; none for a donor that does not say them. */
export function overLimits(job: JobView, offer: CheckedOffer): Over[] {
  const { limits } = offer;
  if (limits === undefined) return [];
  return (['max_wall_s', 'max_out_bytes'] as const).flatMap((need) => (job.needs[need] > limits[need] ? [{ need, asked: job.needs[need], most: limits[need] }] : []));
}

/**
 * A donor that refused the job would refuse it again. One that only went silent may take it
 * back: it may still hold the work, and with a single donor nobody else ever would.
 */
export function refusedBefore(store: Store, job: JobRecord, donor: KeyId): boolean {
  return store.listResults(job.project, job.job_id).some((result) => result.donor === donor && result.status === 'refused');
}

/**
 * The donor gave the job back because its agent CLI could not reach the model, and says it still cannot. The
 * CLI may be on offer all the same, for other models, and which one the job wants is sealed: the donor would
 * only give it back again, and use up an attempt each time.
 */
export function stillOut(store: Store, job: JobRecord, payload: JobView, donor: KeyId, offer: CheckedOffer): boolean {
  const { run } = payload;
  if (run.kind !== 'agent') return false;
  const out = (offer.paused ?? []).filter((pause) => run.adapters.includes(pause.adapter));
  if (out.length === 0) return false;
  const last = store.listResults(job.project, job.job_id).findLast((result) => result.donor === donor);
  if (last?.status !== 'failed') return false;
  const { reason } = readResult(last.envelope).view;
  return out.some(({ why }) => reason === (why === 'rate_limited' ? 'provider_rate_limited' : 'cli_not_logged_in'));
}

/** Why each known donor has not taken the queued job, most lasting reason first. */
export function waitReason(store: Store, job: JobRecord, payload: JobView, known: DonorRecord, nowMs: number, offlineAfterMs: number): WaitReason {
  const reason = misfit(payload, known.donor, known.offer);
  if (reason === 'no_such_adapter' && pausedFor(payload, known)) return 'adapter_paused';
  if (reason !== null) return reason;
  if (refusedBefore(store, job, known.donor)) return 'refused_before';
  if (nowMs - known.seen_ms > offlineAfterMs) return 'offline';
  if (stillOut(store, job, payload, known.donor, known.offer)) return 'adapter_paused';
  if (known.offer.free_slots < 1 && !holds(store, job, known)) return 'busy';
  return 'ready';
}

function pausedFor(payload: JobView, known: DonorRecord): boolean {
  if (payload.run.kind !== 'agent') return false;
  const paused = (known.offer.paused ?? []).map((pause) => pause.adapter);
  return payload.run.adapters.some((adapter) => paused.includes(adapter));
}

/** A donor gets back a job it still holds the work of without a free slot, as claim does. */
function holds(store: Store, job: JobRecord, known: DonorRecord): boolean {
  return (
    known.offer.holding.includes(job.job_id) &&
    store.listLeases(job.project, job.job_id).some((lease) => lease.donor === known.donor)
  );
}

/**
 * Donor records are node-wide, so a project is told only about the donors that concern it: those
 * that accepted the project, and those the job itself names. The rest of the node's donors, and
 * what they can run, are not its business.
 */
function concerns(payload: JobView, known: DonorRecord): boolean {
  return known.offer.projects.includes(payload.project) || payload.donors.allow.includes(known.donor);
}

/** The reason of the donor's last refusal of the job, when its result says one. */
function refusalOf(store: Store, job: JobRecord, donor: KeyId): string | undefined {
  const last = store.listResults(job.project, job.job_id).findLast((result) => result.donor === donor && result.status === 'refused');
  return last === undefined ? undefined : readResult(last.envelope).view.reason;
}

export function waiting(store: Store, job: JobRecord, payload: JobView, nowMs: number, offlineAfterMs: number, admission: Admission): Waiting {
  const donors = store
    .listDonors()
    .filter((known) => admission.donor(known.donor) && concerns(payload, known))
    .map((known): DonorWait => {
      const reason = waitReason(store, job, payload, known, nowMs, offlineAfterMs);
      const wait = { donor: known.donor, reason, last_seen_ms: known.seen_ms };
      if (reason === 'not_enough_resources') return { ...wait, missing: missingFor(payload, known.offer) };
      if (reason === 'over_limits') return { ...wait, over: overLimits(payload, known.offer) };
      // Why, so that whoever sent the job can ask for less, or for what that donor gives, and not find it by trying.
      const why = reason === 'refused_before' ? refusalOf(store, job, known.donor) : undefined;
      return why === undefined ? wait : { ...wait, refused: why };
    });
  const runnable_by = donors.filter(({ reason }) => reason === 'offline' || reason === 'busy' || reason === 'ready' || reason === 'adapter_paused').length;
  const kept = keptFor(store, job, nowMs, offlineAfterMs, admission);
  return { runnable_by, donors, ...(kept === null ? {} : { kept_for: kept }) };
}
