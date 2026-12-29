// The worker of this machine in a terminal: it looks at the one that runs, and is not it. Where nobody can sit at one, a
// pipe or --plain, it says the same things once and ends.

import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { HttpNodeLink, modelsOf, NoReply, parsePolicy, type WorkerSnapshot, type Policy } from '../../worker/index.ts';
import type { Clock } from '../../ports.ts';
import { errorFromWire, NectaryError } from '../../protocol/index.ts';
import { systemClock, systemRandom } from '../../runtime/index.ts';
import { Approvals, type Leave } from '../approvals.ts';
import { loadKey } from '../common.ts';
import { askControl } from '../control.ts';
import type { WorkerHello } from '../worker-desk.ts';
import { WorkerPageView, type WorkerState } from '../worker-page.ts';
import type { NodeContact } from '../worker-view.ts';
import { depthOf } from '../look.ts';
import { EventLog } from '../screen.ts';
import { hasSockets, placeIn, readJson } from '../service.ts';
import { drawer, guard, wanted } from './open.ts';
import { WorkerConsole } from './worker-console.ts';
import { plainText } from './worker-screen.ts';
import { WorkerReader, type WorkerSource } from './worker-state.ts';

const PAGE_MS = 10_000;
/** What the node is asked besides is waited for no longer than this: the rest is known without it. */
const NODE_MS = 3_000;

/** A call of the worker's own page, with the token that is in its folder. */
async function pageCall(url: string, token: string, path: string, body?: unknown): Promise<unknown> {
  let ok: boolean;
  let answer: unknown;
  try {
    const response = await fetch(`${url}/${path}`, {
      headers: { authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(PAGE_MS),
    });
    ok = response.ok;
    answer = await response.json();
  } catch (thrown) {
    throw new NectaryError('unavailable', `the page of the worker does not answer: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  }
  if (!ok) throw errorFromWire(answer);
  return answer;
}

const readPolicy = (path: string): Policy => parsePolicy(JSON.parse(readFileSync(path, 'utf8')));

/** From the policy as it is written: the page names the agent CLIs alone. Empty when it cannot be read, which the worker says itself. */
function modelsIn(path: string): Record<string, string[]> {
  try {
    const policy = readPolicy(path);
    return Object.fromEntries(policy.adapters.map((name) => [name, modelsOf(policy, name)]));
  } catch {
    return {};
  }
}

interface ByFiles {
  state(): Promise<WorkerState>;
  allow(leave: { job_id: string; mark: string; how: Leave }): void;
}

/**
 * A worker whose page is off, from the files of its folder and from the node, which `nectary allow` goes by too: what it
 * lends, for whom, and what waits for a yes. The jobs it has are known to its process alone.
 */
function byFiles(dir: string, node: string, clock: Clock): ByFiles {
  const settings = readJson<{ policy?: string; key?: string }>(join(dir, 'worker.json'), {});
  const policyFile = resolve(dir, settings.policy ?? 'policy.json');
  const keyFile = resolve(dir, settings.key ?? 'worker.key');
  // To look makes no key.
  if (!existsSync(keyFile)) throw new NectaryError('not_found', `the key of the worker is not at ${keyFile}`);
  const key = loadKey(keyFile, systemRandom);
  const link = new HttpNodeLink({ url: node, key });
  const contact: NodeContact = { answers: null, since_ms: clock.nowMs() };
  const heard = (answers: boolean): void => {
    if (contact.answers === answers) return;
    contact.answers = answers;
    contact.since_ms = clock.nowMs();
  };
  const going = new Set<Promise<unknown>>();
  const ask = (path: string): Promise<unknown> => {
    const call = link.session.call({ method: 'GET', path }).then(
      (told) => (heard(true), told),
      (thrown: unknown) => {
        // An error the node answered with is an answer.
        heard(!(thrown instanceof NoReply));
        throw thrown;
      },
    );
    going.add(call);
    call.catch(() => undefined).finally(() => going.delete(call));
    return call;
  };
  const approvals = new Approvals({ policyFile, asked: () => ask('/v1/asks'), clock, onAsk: () => undefined, onChange: () => undefined });
  const view = new WorkerPageView({ machine: hostname().replace(/\.(local|lan|home)$/, ''), key: key.id, node, policyFile, clock, log: new EventLog(null), names: () => ask('/v1/queens'), approvals });
  const snapshot = (): WorkerSnapshot => {
    const policy = readPolicy(policyFile);
    return { policy, free_slots: 0, paused: [], jobs: [] };
  };
  view.begin({ snapshot, contact: () => (contact.answers === null ? null : contact) });
  return {
    state: async () => {
      // The first time it sets off what the node is asked, and the second it has what came of it.
      view.state();
      let cancel: () => void = () => undefined;
      await Promise.race([Promise.allSettled([...going]), new Promise<void>((done) => (cancel = clock.after(NODE_MS, done)))]);
      cancel();
      return view.state();
    },
    allow: (leave) => approvals.allow(leave),
  };
}

/** The worker of `home`, by its socket and its page; where that is off, by its files. */
export function workerSource(home: string, clock: Clock): WorkerSource {
  const place = placeIn(home, 'worker');
  let files: { node: string; by: ByFiles } | null = null;
  const reach = async (): Promise<{ hello: WorkerHello; page: { url: string; token: string } | { off: ByFiles; why: string } } | null> => {
    const hello = hasSockets() ? await askControl<WorkerHello>(place.socket, 'hello') : null;
    if (hello === null) return null;
    if ('url' in hello.page) return { hello, page: { url: hello.page.url, token: readJson<{ token?: string }>(place.token, {}).token ?? '' } };
    if (files?.node !== hello.node) files = { node: hello.node, by: byFiles(place.dir, hello.node, clock) };
    return { hello, page: { off: files.by, why: hello.page.problem } };
  };
  return {
    look: async () => {
      const there = await reach();
      if (there === null) return null;
      const { hello, page } = there;
      const state = 'off' in page ? await page.off.state() : ((await pageCall(page.url, page.token, 'state')) as WorkerState);
      return { hello, state, models: modelsIn(state.policy_file), ...('off' in page ? { partly: `Which jobs run, what is paused and what happened lately is not known here: ${page.why}` } : {}) };
    },
    allow: async (leave) => {
      const there = await reach();
      if (there === null) throw new NectaryError('unavailable', 'the worker of this machine has stopped: nectary worker start');
      if ('off' in there.page) return there.page.off.allow(leave);
      await pageCall(there.page.url, there.page.token, 'allow', leave);
    },
  };
}

/** What there is to do where none runs: one that was never lent has nothing to start. */
export function notRunning(home: string): string {
  if (!hasSockets()) return 'a worker on Windows runs in a terminal of its own, and shows there what it does: nectary worker';
  const { dir } = placeIn(home, 'worker');
  const { node, policy } = readJson<{ node?: string; policy?: string }>(join(dir, 'worker.json'), {});
  return node === undefined || !existsSync(resolve(dir, policy ?? 'policy.json'))
    ? 'no worker runs on this machine, and it works for nobody yet: nectary invite worker, on the machine of a queen, gives the line that has it work for her'
    : 'no worker runs on this machine: nectary worker start starts it';
}

/** All of it once, as it is now: words, or what the screen is made from. */
export async function once(source: WorkerSource, clock: Clock, json: boolean, idle: string): Promise<{ text: string; ok: boolean }> {
  const reader = new WorkerReader(source, clock);
  await reader.refresh();
  const now = reader.now();
  // That none runs is an answer, and no fault.
  const none = !now.runs && now.worker === null && !reader.failed;
  if (none) return { text: json ? `${JSON.stringify({ now_ms: now.now_ms, runs: false, worker: null }, null, 2)}\n` : `${idle}\n`, ok: true };
  return { text: json ? `${JSON.stringify(now, null, 2)}\n` : plainText(now), ok: now.problem === undefined };
}

export async function workerTop(args: string[], home: string, _program: string): Promise<void> {
  const how = wanted(args);
  const { stdin, stdout } = process;
  const source = workerSource(home, systemClock);
  const ink = await drawer(how, 'nectary worker page');
  // One that does not answer is there all the same, and the screen says so.
  const none = ink !== null && (await source.look().catch(() => undefined)) === null;
  if (ink === null || none) {
    const { text, ok } = await once(source, systemClock, how.json, notRunning(home));
    stdout.write(text, () => process.exit(ok ? 0 : 2));
    return;
  }
  const depth = depthOf(process.env);
  await ink.showScreen(new WorkerConsole(new WorkerReader(source, systemClock), { clock: systemClock, depth }), { clock: systemClock, depth, stdin, stdout, guard });
  stdout.write('', () => process.exit(0));
}
