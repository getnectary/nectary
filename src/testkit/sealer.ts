// For tests: messages written in clear and sent sealed, by the code of the bridge and the donor.
// `sealerFor(donors)` gives a function used as `seal` is, for the three kinds that travel sealed.

import { NectaryError, toBase64Url, type Envelope, type JobDraft } from '../protocol/index.ts';
import { checkJob, payloadSha, sealJob, signFollowup, type BlobRef, type FollowupDraft } from '../bridge/index.ts';
import { signResult, type AnyResultDraft } from '../donor/index.ts';
import type { TestKey } from './fixtures.ts';
import { SeededRandom } from './seeded-random.ts';

interface Drafts {
  job: JobDraft;
  followup: FollowupDraft;
  result: AnyResultDraft;
}

export type Sealer = <K extends keyof Drafts>(kind: K, draft: Drafts[K], signer: TestKey) => Envelope;

/**
 * The bytes a test uploads stand for sealed ones, stored under their own hash: the node cannot tell,
 * and a job run by a fake runner never opens them. A test that opens its inputs seals them itself.
 */
function standIn(sha256: string): BlobRef {
  return { stored: sha256, key: toBase64Url(new Uint8Array(32)) };
}

/**
 * A job that names no donor goes to `donors`, as the bridge sends it to those the project accepts.
 * The same draft always gives the same envelope. It remembers the jobs and follow-ups it sealed, so
 * a result it signs for one of them is sealed with that job's key and names that follow-up.
 */
export function sealerFor(...donors: TestKey[]): Sealer {
  const projects = new Map<string, TestKey>();
  const followups = new Map<string, string>();
  const makers: { [K in keyof Drafts]: (draft: Drafts[K], signer: TestKey, random: SeededRandom) => Envelope } = {
    job(draft, signer, random) {
      const job = checkJob(draft);
      if (job.donors.allow.length === 0) job.donors.allow = donors.map((donor) => donor.id).filter((id) => !job.donors.deny.includes(id));
      const refs = new Map(job.inputs.flatMap((input) => (input.kind === 'blob' || input.kind === 'archive' ? [[input.sha256, standIn(input.sha256)] as const] : [])));
      const envelope = sealJob(job, refs, signer, signer.secrets, random);
      projects.set(job.job_id, signer);
      return envelope;
    },
    followup(draft, signer, random) {
      const envelope = signFollowup(draft, false, signer, signer.secrets, random);
      followups.set(`${draft.job_id} ${draft.seq}`, payloadSha(envelope));
      return envelope;
    },
    result(draft, signer, random) {
      const project = projects.get(draft.job_id);
      if (project === undefined) throw new NectaryError('internal', `job ${draft.job_id} was not sealed here`);
      return signResult(
        draft,
        {
          jobKey: project.secrets.jobKey(draft.job_id),
          followup: followups.get(`${draft.job_id} ${draft.seq}`) ?? 'f'.repeat(64),
          files: new Map((draft.files ?? []).map((file) => [file.name, standIn(file.sha256)])),
          tail: null,
        },
        signer,
        random,
      );
    },
  };
  return (kind, draft, signer) => makers[kind](draft, signer, new SeededRandom(1));
}
