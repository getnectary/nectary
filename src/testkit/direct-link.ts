// A worker's link to a node in the same process: no network, and a switch to cut it, for tests of a
// worker that loses the node and finds it again.

import { type Envelope, type KeyId } from '../protocol/index.ts';
import { NoReply, type NodeLink } from '../worker/index.ts';
import { joined, type Body } from '../node/index.ts';
import type { Beat, ClaimReply, HeartbeatAnswer, Node, Offer, ResultAnswer, Store } from '../node/index.ts';

export interface LinkCall {
  call: 'claim' | 'heartbeat' | 'putBlob' | 'getBlob' | 'result';
  /** False when the link was cut and the node never saw it. */
  reached: boolean;
}

export class DirectLink implements NodeLink {
  private up = true;
  /** The claims the node may be holding for this worker, each with its line. */
  private readonly lines = new Set<AbortController>();
  /** The next this many calls reach the node, are applied, and their reply is lost. */
  loseReplies = 0;
  readonly calls: LinkCall[] = [];

  private readonly node: Node;
  private readonly store: Store;
  private readonly worker: KeyId;

  constructor(node: Node, store: Store, worker: KeyId) {
    this.node = node;
    this.store = store;
    this.worker = worker;
  }

  /** While false, every call fails with `NoReply` and the node sees nothing; a claim it holds loses its line. */
  get reachable(): boolean {
    return this.up;
  }

  set reachable(up: boolean) {
    this.up = up;
    if (!up) for (const line of [...this.lines]) line.abort();
  }

  claim(claimId: string, offer: Offer, waitMs = 0, cut?: AbortSignal): Promise<ClaimReply> {
    this.calls.push({ call: 'claim', reached: this.reachable });
    if (!this.reachable || cut?.aborted === true) return Promise.reject(new NoReply());
    const line = new AbortController();
    this.lines.add(line);
    const hangUp = (): void => line.abort();
    cut?.addEventListener('abort', hangUp, { once: true });
    return new Promise<ClaimReply>((resolve, reject) => {
      line.signal.addEventListener('abort', () => reject(new NoReply('the line was cut while the node held the claim')), { once: true });
      this.node.claims.claim(this.worker, claimId, offer, waitMs, line.signal).then((reply) => {
        if (this.loseReplies === 0 || line.signal.aborted) return resolve(reply);
        this.loseReplies -= 1;
        reject(new NoReply('the reply was lost after the node applied the call'));
      }, reject);
    }).finally(() => {
      this.lines.delete(line);
      cut?.removeEventListener('abort', hangUp);
    });
  }

  heartbeat(leaseId: string, beat: Beat): Promise<HeartbeatAnswer> {
    return this.through('heartbeat', () => this.node.leases.heartbeat(this.worker, leaseId, beat));
  }

  putBlob(queen: KeyId, sha256: string, body: Body): Promise<void> {
    return this.through('putBlob', () => this.store.putBlob(queen, sha256, joined(body)));
  }

  getBlob(queen: KeyId, sha256: string): Promise<Uint8Array> {
    return this.through('getBlob', () => this.node.leases.getBlob(this.worker, queen, sha256));
  }

  result(leaseId: string, envelope: Envelope): Promise<ResultAnswer> {
    return this.through('result', () => this.node.leases.result(leaseId, envelope));
  }

  private through<T>(call: LinkCall['call'], fn: () => T): Promise<T> {
    this.calls.push({ call, reached: this.reachable });
    if (!this.reachable) return Promise.reject(new NoReply());
    try {
      const value = fn();
      if (this.loseReplies > 0) {
        this.loseReplies -= 1;
        return Promise.reject(new NoReply('the reply was lost after the node applied the call'));
      }
      return Promise.resolve(value);
    } catch (error) {
      return Promise.reject(error);
    }
  }
}
