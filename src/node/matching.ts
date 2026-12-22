// Whether a donor can run a job, and if not, why. The same answer serves claim (which job to hand
// out) and status (why a queued job still waits), so the two can never disagree.

import type { Job, KeyId } from '../protocol/index.ts';
import type { DonorRecord, JobRecord, Store } from './store.ts';
import type { CheckedOffer } from './wire.ts';

/** A reason the donor can never run the job as long as its offer stays the same. */
export type MisfitReason =
  | 'denied_by_job'
  | 'project_not_accepted'
  | 'kind_not_offered'
  | 'no_such_adapter'
  | 'sandbox_not_offered'
  | 'no_such_image'
  | 'not_enough_resources'
  | 'host_not_allowed';

/**
 * Why a known donor has not taken a queued job. After the misfits:
 * `adapter_paused`: it has an agent CLI the job asks for, but left it out for now (rate limited,
 * not logged in): it may take the job later;
 * `refused_before`: it refused this job, and would again;
 * `offline`: not heard from for a lease period;
 * `busy`: its last claim had no free slot;
 * `ready`: nothing stops it: it takes the job at its next claim, unless older jobs come first.
 */
export type WaitReason = MisfitReason | 'adapter_paused' | 'refused_before' | 'offline' | 'busy' | 'ready';

export interface DonorWait {
  donor: KeyId;
  reason: WaitReason;
  /** The donor's last claim or heartbeat: how long an `offline` one has been gone. */
  last_seen_ms: number;
}

export interface Waiting {
  /** Known donors that could ever run the job: those only offline, busy or ready. */
  runnable_by: number;
  donors: DonorWait[];
}

/** The first of the job's requirements this donor's offer does not meet, or null when it fits. */
export function misfit(job: Job, donor: KeyId, offer: CheckedOffer): MisfitReason | null {
  if (job.donors.deny.includes(donor)) return 'denied_by_job';
  if (job.donors.allow.length > 0 && !job.donors.allow.includes(donor)) return 'denied_by_job';
  if (!offer.projects.includes(job.project)) return 'project_not_accepted';
  if (!offer.kinds.includes(job.run.kind)) return 'kind_not_offered';
  if (job.run.kind === 'agent' && !job.run.adapters.some((adapter) => offer.adapters.includes(adapter))) {
    return 'no_such_adapter';
  }
  const { sandbox, image, resources, egress } = job.needs;
  if (sandbox === 'any' ? offer.sandboxes.length === 0 : !offer.sandboxes.includes(sandbox)) return 'sandbox_not_offered';
  if (image !== undefined && !offer.images.includes(image)) return 'no_such_image';
  if (resources.cpu !== undefined && resources.cpu > (offer.resources.cpu ?? 0)) return 'not_enough_resources';
  if (resources.memory_mb !== undefined && resources.memory_mb > (offer.resources.memory_mb ?? 0)) return 'not_enough_resources';
  if (resources.gpu === true && offer.resources.gpu !== true) return 'not_enough_resources';
  if (offer.egress !== 'any' && !egress.every((host) => offer.egress.includes(host))) return 'host_not_allowed';
  return null;
}

/**
 * A donor that refused the job would refuse it again. One that only went silent may take it
 * back: it may still hold the work, and with a single donor nobody else ever would.
 */
export function refusedBefore(store: Store, job: JobRecord, donor: KeyId): boolean {
  return store.listResults(job.project, job.job_id).some((result) => result.donor === donor && result.status === 'refused');
}

/** Why each known donor has not taken the queued job, most lasting reason first. */
export function waitReason(store: Store, job: JobRecord, payload: Job, known: DonorRecord, nowMs: number, offlineAfterMs: number): WaitReason {
  const reason = misfit(payload, known.donor, known.offer);
  if (reason === 'no_such_adapter' && pausedFor(payload, known)) return 'adapter_paused';
  if (reason !== null) return reason;
  if (refusedBefore(store, job, known.donor)) return 'refused_before';
  if (nowMs - known.seen_ms > offlineAfterMs) return 'offline';
  if (known.offer.free_slots < 1 && !holds(store, job, known)) return 'busy';
  return 'ready';
}

function pausedFor(payload: Job, known: DonorRecord): boolean {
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
function concerns(payload: Job, known: DonorRecord): boolean {
  return known.offer.projects.includes(payload.project) || payload.donors.allow.includes(known.donor);
}

export function waiting(store: Store, job: JobRecord, payload: Job, nowMs: number, offlineAfterMs: number): Waiting {
  const donors = store
    .listDonors()
    .filter((known) => concerns(payload, known))
    .map((known) => ({
      donor: known.donor,
      reason: waitReason(store, job, payload, known, nowMs, offlineAfterMs),
      last_seen_ms: known.seen_ms,
    }));
  const runnable_by = donors.filter(({ reason }) => reason === 'offline' || reason === 'busy' || reason === 'ready' || reason === 'adapter_paused').length;
  return { runnable_by, donors };
}
