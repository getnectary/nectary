// A project's link to a node in the same process: no network, and a switch to cut it, for tests
// of a bridge that loses the node and finds it again.

import type { Envelope, KeyId } from '../protocol/index.ts';
import type { ProjectLink } from '../bridge/index.ts';
import type { FollowupAnswer, JobStatus, Node, NodeEvent, StateAnswer, SubmitAnswer, WorkerInfo } from '../node/index.ts';
import { NoReply } from '../donor/index.ts';

export class DirectProjectLink implements ProjectLink {
  /** While false, every call fails with `NoReply` and the node sees nothing. */
  reachable = true;
  /** The next this many calls reach the node, are applied, and their reply is lost. */
  loseReplies = 0;
  readonly calls: Array<{ call: string; reached: boolean }> = [];

  private readonly node: Node;
  private readonly project: KeyId;

  constructor(node: Node, project: KeyId) {
    this.node = node;
    this.project = project;
  }

  submit(job: Envelope): Promise<SubmitAnswer> {
    return this.through('submit', () => this.node.jobs.submit(job));
  }

  status(jobId: string): Promise<JobStatus> {
    return this.through('status', () => this.node.jobs.status(this.project, jobId));
  }

  followup(followup: Envelope): Promise<FollowupAnswer> {
    return this.through('followup', () => this.node.jobs.followup(followup));
  }

  cancel(cancel: Envelope): Promise<StateAnswer> {
    return this.through('cancel', () => this.node.jobs.cancel(cancel));
  }

  close(jobId: string): Promise<StateAnswer> {
    return this.through('close', () => this.node.jobs.close(this.project, jobId));
  }

  results(jobId: string): Promise<Envelope[]> {
    return this.through('results', () => this.node.jobs.results(this.project, jobId));
  }

  putBlob(sha256: string, bytes: Uint8Array): Promise<void> {
    return this.through('putBlob', () => this.node.jobs.putBlob(this.project, sha256, bytes));
  }

  getBlob(sha256: string): Promise<Uint8Array> {
    return this.through('getBlob', () => this.node.jobs.getBlob(this.project, sha256));
  }

  events(cursor: number, waitMs: number): Promise<NodeEvent[]> {
    this.calls.push({ call: 'events', reached: this.reachable });
    if (!this.reachable) return Promise.reject(new NoReply());
    let pending: Promise<NodeEvent[]>;
    try {
      pending = this.node.feed.events(this.project, cursor, waitMs);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.loseReplies > 0) {
      this.loseReplies -= 1;
      return pending.then(() => Promise.reject(new NoReply('the reply was lost after the node applied the call')));
    }
    return pending;
  }

  workers(): Promise<WorkerInfo[]> {
    return this.through('workers', () => this.node.jobs.workers(this.project));
  }

  private through<T>(call: string, fn: () => T): Promise<T> {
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
