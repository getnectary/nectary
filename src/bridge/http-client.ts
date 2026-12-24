// A project's link to a node over HTTP. Sessions, and their renewal, are `HttpSession`'s.

import type { Envelope } from '../protocol/index.ts';
import { HttpSession, type HttpSessionOptions } from '../donor/index.ts';
import type { Arriving, Body, FollowupAnswer, JobStatus, Joined, NodeEvent, StateAnswer, SubmitAnswer, WorkerInfo } from '../node/index.ts';
import type { ProjectLink } from './link.ts';

export class HttpProjectLink implements ProjectLink {
  private readonly http: HttpSession;

  constructor(options: Omit<HttpSessionOptions, 'role'>) {
    this.http = new HttpSession({ ...options, role: 'project' });
  }

  get session(): HttpSession {
    return this.http;
  }

  async submit(job: Envelope): Promise<SubmitAnswer> {
    return (await this.http.call({ method: 'POST', path: '/v1/jobs', json: job })) as SubmitAnswer;
  }

  async status(jobId: string): Promise<JobStatus> {
    return (await this.http.call({ method: 'GET', path: `/v1/jobs/${seg(jobId)}` })) as JobStatus;
  }

  async followup(followup: Envelope): Promise<FollowupAnswer> {
    return (await this.http.call({ method: 'POST', path: `/v1/jobs/${seg(jobOf(followup))}/followups`, json: followup })) as FollowupAnswer;
  }

  async cancel(cancel: Envelope): Promise<StateAnswer> {
    return (await this.http.call({ method: 'POST', path: `/v1/jobs/${seg(jobOf(cancel))}/cancel`, json: cancel })) as StateAnswer;
  }

  async close(jobId: string): Promise<StateAnswer> {
    return (await this.http.call({ method: 'POST', path: `/v1/jobs/${seg(jobId)}/close` })) as StateAnswer;
  }

  async results(jobId: string): Promise<Envelope[]> {
    return (await this.http.call({ method: 'GET', path: `/v1/jobs/${seg(jobId)}/results` })) as Envelope[];
  }

  async putBlob(sha256: string, body: Body): Promise<void> {
    await this.http.call({ method: 'PUT', path: `/v1/blobs/${seg(sha256)}`, body });
  }

  getBlob(sha256: string): Promise<Arriving> {
    return this.http.download(`/v1/blobs/${seg(sha256)}`);
  }

  async events(cursor: number, waitMs: number): Promise<NodeEvent[]> {
    const waitS = (Math.max(0, Math.round(waitMs)) / 1000).toFixed(3);
    return (await this.http.call({ method: 'GET', path: `/v1/events?cursor=${cursor}&wait_s=${waitS}`, holdMs: waitMs })) as NodeEvent[];
  }

  /** Has the node let in one donor, by the token whose `invitationId` this is. The same again changes nothing. */
  async invite(id: string, forMs: number, name?: string): Promise<void> {
    await this.http.call({ method: 'POST', path: '/v1/invitations', json: { id, for_ms: forMs, ...(name === undefined ? {} : { name }) } });
  }

  /** The donors that came to the node by this project's invitations, as the node says. */
  async joined(): Promise<Joined[]> {
    return (await this.http.call({ method: 'GET', path: '/v1/joined' })) as Joined[];
  }

  async workers(): Promise<WorkerInfo[]> {
    return (await this.http.call({ method: 'GET', path: '/v1/workers' })) as WorkerInfo[];
  }
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

/** The job an envelope is about, read without checking it: the node checks it, and refuses a mismatch. */
function jobOf(envelope: Envelope): string {
  try {
    const payload = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8')) as { job_id?: unknown };
    return typeof payload.job_id === 'string' ? payload.job_id : '-';
  } catch {
    return '-';
  }
}
