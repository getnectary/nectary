// The donor's way to the node. The donor loop only sees this port, so the same loop runs over HTTP,
// over an in-memory link in tests, or over a link that drops and delays on purpose.

import type { Envelope, KeyId } from '../protocol/index.ts';
import type { Arriving, Beat, Body, ClaimReply, HeartbeatAnswer, Offer, ResultAnswer } from '../node/index.ts';

/**
 * One donor's calls to one node; the link knows which donor it speaks for. A call the node answered
 * with an error rejects with that `NectaryError`; a call that got no answer at all rejects with
 * `NoReply`, and the node may or may not have applied it.
 */
export interface NodeLink {
  /**
   * `waitMs`: how long the node may hold a claim it has nothing for, until a job comes. A node of before
   * does not, and answers at once. `cut`: hangs up on a claim that is held; it rejects with `NoReply`.
   */
  claim(claimId: string, offer: Offer, waitMs?: number, cut?: AbortSignal): Promise<ClaimReply>;
  heartbeat(leaseId: string, beat: Beat): Promise<HeartbeatAnswer>;
  putBlob(project: KeyId, sha256: string, body: Body): Promise<void>;
  /**
   * An input of a job this donor holds or held a lease on, as the project uploaded it. What comes is
   * not checked against its hash; a line cut on the way throws `NoReply` while it is read.
   */
  getBlob(project: KeyId, sha256: string): Promise<Arriving>;
  result(leaseId: string, envelope: Envelope): Promise<ResultAnswer>;
}

/** The call got no reply: connection refused, reset or timed out. */
export class NoReply extends Error {
  constructor(message = 'no reply from the node') {
    super(message);
    this.name = 'NoReply';
  }
}
