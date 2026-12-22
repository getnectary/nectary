// The bridge's way to the node. The bridge only sees this port, so the same logic runs over HTTP,
// over an in-memory link in tests, or over a link that drops and delays on purpose.

import type { Envelope } from '../protocol/index.ts';
import type { FollowupAnswer, JobStatus, NodeEvent, StateAnswer, SubmitAnswer, WorkerInfo } from '../node/index.ts';

/**
 * One project's calls to one node; the link knows which project it speaks for. A call the node
 * answered with an error rejects with that `NectaryError`. Anything else it rejects with means no
 * answer came, and the node may or may not have applied the call.
 */
export interface ProjectLink {
  submit(job: Envelope): Promise<SubmitAnswer>;
  status(jobId: string): Promise<JobStatus>;
  followup(followup: Envelope): Promise<FollowupAnswer>;
  cancel(cancel: Envelope): Promise<StateAnswer>;
  close(jobId: string): Promise<StateAnswer>;
  results(jobId: string): Promise<Envelope[]>;
  putBlob(sha256: string, bytes: Uint8Array): Promise<void>;
  getBlob(sha256: string): Promise<Uint8Array>;
  /** Events after `cursor`, waiting up to `waitMs` (the node cuts it to its own bound) for one. */
  events(cursor: number, waitMs: number): Promise<NodeEvent[]>;
  workers(): Promise<WorkerInfo[]>;
}
