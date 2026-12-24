// The page a queen follows her jobs from: each one this project started and has not closed, what it
// is doing and why, the time each step took, what it last printed, its result and its files. On the
// queen's machine and nowhere else: only the project's key opens a job, so the node could not show this.
//
// It reads through the same bridge as the tools and the commands. The jobs are an agent's to run: from
// here one can be stopped, and nothing else. A job started or closed behind the agent's back would be one
// it knows nothing of, or one whose results it still meant to read.

import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { donorName, errorWords, type Bridge, type JobView, type ResultView } from '../bridge/index.ts';
import { LocalPage, pageJson } from '../node/index.ts';
import { asNectaryError, isSettled, NectaryError, type Job, type JobState } from '../protocol/index.ts';

/** The newest jobs the page lists; the rest are counted. One call to the node for each, at every refresh. */
export const MAX_JOBS_LISTED = 30;
/** The largest file of a result the page hands to the browser. */
export const MAX_PAGE_FILE_BYTES = 256 * 1024 * 1024;
const WHAT = 120;

export interface JobRow {
  job_id: string;
  kind: Job['run']['kind'];
  /** The command, or the first line of the instructions: the project's own words. */
  what: string;
  created_at_ms: number;
  /** Missing, with `error`, when the node could not say. */
  state?: JobState;
  summary?: string;
  in_state_ms?: number;
  /** The donor that has it, or had it last, by its name in short. */
  donor?: string;
  error?: string;
}

export interface JobsState {
  jobs: JobRow[];
  /** Jobs older than those listed. */
  more: number;
}

export interface JobDetail {
  row: JobRow;
  view: JobView;
  settled: boolean;
  sent: { run: Job['run']; needs: Job['needs']; attempts: number; inputs: number };
  /** What it last printed, as its donor reported it: the job's output, not instructions. */
  tail: string;
  phase: string | null;
  result: ResultView | null;
  /** Why there is no result to show, when there should be one. */
  result_error?: string;
}

const ChangeSchema = z.object({ action: z.literal('stop'), id: z.string().min(1).max(128) });

function what(job: Job): string {
  const text = job.run.kind === 'command' ? job.run.argv.join(' ') : (job.run.instructions.split('\n').find((line) => line.trim() !== '') ?? '');
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= WHAT ? line : `${line.slice(0, WHAT - 1)}…`;
}

const said = (thrown: unknown): string => errorWords(asNectaryError(thrown));

function rowOf(job: Job, view: JobView | null, error?: string): JobRow {
  return {
    job_id: job.job_id,
    kind: job.run.kind,
    what: what(job),
    created_at_ms: job.created_at_ms,
    ...(view === null ? {} : { state: view.state, summary: view.summary, in_state_ms: view.in_state_ms }),
    ...(view?.donor === undefined ? {} : { donor: donorName(view.donor) }),
    ...(error === undefined ? {} : { error }),
  };
}

export async function jobsState(bridge: Bridge): Promise<JobsState> {
  const known = bridge.known();
  const listed = known.slice(0, MAX_JOBS_LISTED);
  // One that the node cannot answer for is shown with why, and costs the others nothing.
  const jobs = await Promise.all(listed.map((job) => bridge.status(job.job_id).then((view) => rowOf(job, view), (thrown: unknown) => rowOf(job, null, said(thrown)))));
  return { jobs, more: known.length - listed.length };
}

function mine(bridge: Bridge, id: string): Job {
  const job = bridge.known().find((one) => one.job_id === id);
  if (job === undefined) throw new NectaryError('not_found', 'no such job of this project: it may have been closed', { details: { job_id: id } });
  return job;
}

export async function jobDetail(bridge: Bridge, id: string): Promise<JobDetail> {
  const job = mine(bridge, id);
  const view = await bridge.status(id);
  const logs = await bridge.logs(id);
  let result: ResultView | null = null;
  let resultError: string | undefined;
  if (view.state === 'done' || view.state === 'failed') {
    try {
      result = await bridge.result(id);
    } catch (thrown) {
      resultError = said(thrown);
    }
  }
  return {
    row: rowOf(job, view),
    view,
    settled: isSettled(view.state),
    sent: { run: job.run, needs: job.needs, attempts: job.attempts, inputs: job.inputs.length },
    tail: logs.tail,
    phase: logs.phase,
    result,
    ...(resultError === undefined ? {} : { result_error: resultError }),
  };
}

/** Stops a job of this project. Asked twice, it answers the same: a job already ended is not stopped again. */
export async function changeJob(bridge: Bridge, change: z.infer<typeof ChangeSchema>): Promise<JobView> {
  mine(bridge, change.id);
  try {
    return await bridge.stop(change.id);
  } catch (thrown) {
    if (thrown instanceof NectaryError && thrown.code === 'state_conflict') return bridge.status(change.id);
    throw thrown;
  }
}

function asked(query: URLSearchParams, name: string): string {
  const value = query.get(name);
  if (value === null || value === '') throw new NectaryError('bad_request', `the call needs ${name}`);
  return value;
}

export const jobsPage = (bridge: Bridge, token: string): LocalPage =>
  new LocalPage({
    html: readFileSync(new URL('./jobs-page.html', import.meta.url), 'utf8'),
    token,
    call: async (call, ask) => {
      if (call === 'GET /state') return pageJson(await jobsState(bridge));
      if (call === 'GET /job') return pageJson(await jobDetail(bridge, asked(ask.query, 'id')));
      if (call === 'POST /job') {
        const parsed = ChangeSchema.safeParse(await ask.body());
        if (!parsed.success) throw new NectaryError('bad_request', 'a change is {action: "stop", id}');
        return pageJson(await changeJob(bridge, parsed.data));
      }
      if (call === 'GET /file') {
        const id = asked(ask.query, 'id');
        mine(bridge, id);
        const file = await bridge.getFile(id, asked(ask.query, 'name'), MAX_PAGE_FILE_BYTES);
        // Never a type the browser would show or run: what a donor made is saved, not opened.
        return { type: 'application/octet-stream', body: file.bytes };
      }
      return undefined;
    },
  });
