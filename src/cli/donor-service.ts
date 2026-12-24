// `nectary donor start | stop | status | page | reset-password`: the donor of this machine as something that is there, and not a terminal
// that must stay open. It does not come back by itself after a reboot: its owner says when the machine is lent.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { duration } from '../bridge/index.ts';
import { readAddress } from '../donor/index.ts';
import { systemClock } from '../runtime/index.ts';
import { fail } from './common.ts';
import { askControl } from './control.ts';
import type { DonorHello } from './donor-desk.ts';
import { openedLines } from './donor-door.ts';
import { done, next, tell as say, type Said } from './look.ts';
import { alive, codePrint, hasSockets, inSandbox, launch, logoutNote, openBrowser, placeIn, readJson, sleep, type Place } from './service.ts';

export const DONOR_WORDS = ['start', 'stop', 'status', 'page', 'reset-password'] as const;
export type DonorWord = (typeof DONOR_WORDS)[number];

const LOOK_MS = 50;
/** For one that says nothing. One that says what it is at, such as getting an image, is waited for. */
const SILENT_MS = 20_000;
const READY_MS = 10 * 60_000;
const STOP_MS = 30_000;

const helloOf = (place: Place): Promise<DonorHello | null> => askControl<DonorHello>(place.socket, 'hello');
const jobs = (count: number): string => (count === 1 ? 'the job that runs ends' : `the ${count} jobs that run end`);

/** True when it runs what it would if it was started now: the program on disk, for the node and with the page that are written. */
function isAsNow(place: Place, there: DonorHello): boolean {
  const { node, 'open-page': openPage } = readJson<{ node?: string; 'open-page'?: string }>(join(place.dir, 'donor.json'), {});
  return there.print === codePrint() && there.node === node && there.open_page === (openPage ?? null);
}

/** After a line that lends this machine: whatever runs here takes it up, and if nothing does it is started. */
export async function lendFromNow(home: string, program: string, fresh: boolean): Promise<void> {
  const place = placeIn(home, 'donor');
  const there = await helloOf(place);
  if (there !== null && isAsNow(place, there)) return shown(place, there, done('the donor that runs here takes it up by itself'));
  // One of before said nothing of itself, and a second one over its folder would take its jobs for leftovers.
  if (there === null && !fresh && !existsSync(place.token)) return say('if a donor runs here, it takes it up by itself; if none does: nectary donor start');
  await startService(home, program);
}

/** Has a donor run here from now on, as it is written and of the code that is on disk now. */
async function startService(home: string, program: string): Promise<void> {
  if (!hasSockets()) fail('there is no service on Windows: nectary donor, in a terminal that stays open');
  if (inSandbox()) fail("a donor started from inside an agent's sandbox would be held in it: nectary donor start, in a terminal of your own");
  const place = placeIn(home, 'donor');
  const policy = readJson<{ node?: string; policy?: string }>(join(place.dir, 'donor.json'), {});
  if (policy.node === undefined || !existsSync(policy.policy ?? join(place.dir, 'policy.json'))) fail('this machine lends itself to nobody yet: the page of a machine that sends work gives the line for it, and so does nectary invite donor there');
  const there = await helloOf(place);
  if (there !== null) {
    if (isAsNow(place, there)) return shown(place, there, done(`it runs already, process ${there.pid}`));
    if (!there.alone) return say(`a donor runs already, process ${there.pid}, as it was before: start it again where it runs`);
    await askControl(place.socket, 'renew');
    if (there.running > 0) return shown(place, there, `it runs as it was before, process ${there.pid}, and starts again by itself as it is now once ${jobs(there.running)}`);
    await gone(place, there.pid);
    return shown(place, await ready(place, null), done('it was started again, as it is now'));
  }
  const child = launch(place, program, ['donor', 'run']);
  const now = await ready(place, child);
  const note = logoutNote();
  await shown(place, now, done(`this machine lends itself from now on, process ${now.pid}, also with this terminal closed`));
  if (note !== null) say(note);
}

/** True while one that was started at the same moment by another command is on its way. */
function another({ running }: Place): boolean {
  const { pid } = readJson<{ pid?: number }>(running, {});
  return pid !== undefined && alive(pid);
}

/** Waits until it takes work, saying meanwhile what it is at. */
async function ready(place: Place, child: ReturnType<typeof launch> | null): Promise<DonorHello> {
  let told = '';
  let heard = systemClock.nowMs();
  for (const until = heard + READY_MS; systemClock.nowMs() < until; await sleep(LOOK_MS)) {
    // One that is slow to answer while it starts has not failed to.
    const now = await helloOf(place).catch(() => null);
    if (now?.ready === true) return now;
    if (now !== null) {
      heard = systemClock.nowMs();
      if (now.doing !== null && now.doing !== told) process.stderr.write(`${(told = now.doing)}\n`);
    } else if ((child?.ended() != null && !another(place)) || systemClock.nowMs() - heard > SILENT_MS) break;
  }
  const said = child?.said() ?? '';
  return fail(`the donor did not start: ${child?.ended() ?? 'it does not answer'}${said === '' ? '' : `\n${said}`}\nall it said is in ${place.log}`);
}

async function gone(place: Place, pid: number): Promise<void> {
  for (const until = systemClock.nowMs() + STOP_MS; systemClock.nowMs() < until; await sleep(LOOK_MS)) {
    const now = await helloOf(place).catch(() => undefined);
    if (now === null || (now !== undefined && now.pid !== pid)) return;
  }
  fail(`process ${pid} does not end; what it is at is in ${place.log}`);
}

async function shown(place: Place, now: DonorHello, first: Said): Promise<void> {
  say(first);
  if (now.opened !== null) say(`its page ${openedLines(now.opened).join('\n')}`);
  if ('problem' in now.page) return say(now.page.problem);
  const { ticket } = (await askControl<{ ticket: string }>(place.socket, 'ticket'))!;
  const address = `${now.page.url}/#${ticket}`;
  say(`${now.page.url} shows what it lends and what it runs, for a browser of this machine. To let one in, good once and for two minutes:`, next(address));
  openBrowser(address);
}

export async function donorWord(word: DonorWord, words: string[], home: string, program: string): Promise<void> {
  const json = word === 'status' && words.length === 1 && words[0] === '--json';
  if (words.length > 0 && !json) fail(`nectary donor ${word} takes ${word === 'status' ? 'only --json' : 'nothing else'}`);
  const place = placeIn(home, 'donor');
  if (word === 'start') return startService(home, program);
  const there = await helloOf(place);
  if (word === 'stop') {
    if (there === null) return say('no donor of this machine runs');
    await askControl(place.socket, 'stop');
    await gone(place, there.pid);
    return say(done(`stopped, process ${there.pid}: this machine is lent to nobody until nectary donor start${there.running === 0 ? '' : `. ${there.running === 1 ? 'A job was' : `${there.running} jobs were`} running: it begins again here or on another machine if it has attempts left, else it ends lost`}`));
  }
  if (word === 'reset-password') {
    if (there === null) fail('it does not run, and it is what asks for the password: nectary donor start');
    const { code } = (await askControl<{ code: string }>(place.socket, 'reopen'))!;
    return say(`the password is good no more, nor is any browser of another machine let in. ${there.opened !== null && 'urls' in there.opened ? there.opened.urls[0] : 'Its page'} asks for this code, and sets the next: ${code}`);
  }
  if (word === 'status') {
    if (json) return say(JSON.stringify(there === null ? { runs: false } : { runs: true, ...there, log: place.log }, null, 2));
    if (there === null) return say('it does not run: this machine is lent to nobody. nectary donor start');
    return say(
      [
        `runs for ${duration(Math.max(0, Math.round((systemClock.nowMs() - there.since_ms) / 1000)) * 1000)}, process ${there.pid}${there.alone ? '' : ', in a terminal or under a service manager'}`,
        ...(there.doing === null ? [] : [`  now      ${there.doing}`]),
        `  jobs     ${there.running === 0 ? 'none runs' : `${there.running} running`}`,
        ...(there.asking === 0 ? [] : [`  asked    ${there.asking === 1 ? 'a job waits' : `${there.asking} jobs wait`} for more than this machine gives: nectary donor page, or nectary allow`]),
        `  node     ${readAddress(there.node).url}`,
        `  page     ${'url' in there.page ? there.page.url : there.page.problem}`,
        ...(there.opened === null ? [] : openedLines(there.opened).map((line, at) => (at === 0 ? `           ${line}` : `         ${line}`))),
        ...(there.alone ? [`  log      ${place.log}`] : []),
        ...(there.renewing ? [`  it starts again by itself, as it is now, once ${jobs(there.running)}`] : []),
      ].join('\n'),
    );
  }
  if (there === null) fail('it does not run, and it is what gives the page: nectary donor start');
  await shown(place, there, `it runs, process ${there.pid}`);
}
