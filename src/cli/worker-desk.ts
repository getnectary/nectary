// What a worker that runs has beside its work: that it is the only one of its folder, the socket by which the commands of
// this machine speak to it, and its page. So whoever owns the machine finds it the same whether it was started in a
// terminal, by a service manager or by itself.

import { linkSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Server } from 'node:http';
import { NectaryError } from '../protocol/index.ts';
import { systemClock } from '../runtime/index.ts';
import { askControl, listenControl } from './control.ts';
import { openDoor, type Opened } from './worker-door.ts';
import { workerPage, type WorkerPageView } from './worker-page.ts';
import { placesOf } from './places.ts';
import { alive, codePrint, commandOf, ownFolder, readJson, showPage, ticketsHere, tokenIn, type Place, type Shown } from './service.ts';

/** Where its page is unless something else is there the first time. */
const PAGE_PORT = 7078;

export interface WorkerHello {
  pid: number;
  /** Of the code it runs. */
  print: string;
  since_ms: number;
  /** Started by `nectary worker start`, in no terminal: it can start itself again. */
  alone: boolean;
  /** It takes work. Until then `doing` says what it is at. */
  ready: boolean;
  doing: string | null;
  /** Asked to start again with newer code, once what runs has ended. */
  renewing: boolean;
  page: Shown;
  /** Its page for other machines, when its owner had it open. */
  opened: Opened | null;
  /** Where that was told to be. */
  open_page: string | null;
  node: string;
  /** Jobs that run now. */
  running: number;
  /** Jobs that wait for a leave of its owner. */
  asking: number;
}

export interface DeskOptions {
  place: Place;
  alone: boolean;
  /** As its owner said, or as it was kept from the first time. */
  page: string | undefined;
  keepPage: (page: string) => void;
  /** Where its page for other machines is to be; undefined or `off`: there is none. */
  openPage: string | undefined;
  /** For its log. */
  say: (line: string) => void;
  /** The file that has it, for what is said of it. */
  settings: string;
  node: string;
  view: WorkerPageView;
  /** Ends the worker. */
  stop: () => void;
  /** Has it start again with the code on disk once what runs has ended. */
  renew: () => void;
}

export interface Desk {
  /** Lets go of it all: another may take the place from then on. */
  close(): Promise<void>;
  page: Shown;
  opened: Opened | null;
}

/** Takes the folder for this process alone; two workers over one folder would each take the other's jobs for leftovers. */
export async function takePlace(place: Place): Promise<() => void> {
  ownFolder(place.dir);
  ownFolder(dirname(place.socket));
  const refuse = (pid: number | undefined): never => {
    throw new NectaryError('state_conflict', `a worker of ${place.home} runs already, process ${pid}: nectary worker status says how it is, and nectary worker stop ends it`);
  };
  const pidNow = (): number | undefined => readJson<{ pid?: number }>(place.running, {}).pid;
  const before = await askControl<WorkerHello>(place.socket, 'hello').catch(() => null);
  if (before !== null) refuse(before.pid);
  const mine = join(place.dir, `running.${process.pid}`);
  writeFileSync(mine, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  try {
    for (let tries = 0; ; tries += 1) {
      try {
        // Whole and only if there is none, both in one step.
        linkSync(mine, place.running);
        return () => rmSync(place.running, { force: true });
      } catch (thrown) {
        if ((thrown as NodeJS.ErrnoException).code !== 'EEXIST' || tries > 2) throw thrown;
      }
      const pid = pidNow();
      if (pid !== undefined && pid !== process.pid && alive(pid) && /\b(worker|donor)\b/.test(commandOf(pid))) refuse(pid);
      // Of one that was killed; unless another took its place while this one looked.
      if (pidNow() === pid) rmSync(place.running, { force: true });
    }
  } finally {
    rmSync(mine, { force: true });
  }
}

export async function openDesk({ place, alone, page: told, keepPage, openPage, say, settings, node, view, stop, renew }: DeskOptions): Promise<Desk> {
  // Before anything else, so that it is of the code that was loaded.
  const print = codePrint();
  const letGo = await takePlace(place);
  const since = systemClock.nowMs();
  const tickets = ticketsHere();
  const page = workerPage({ view, token: tokenIn(place.token), tickets, places: placesOf({ home: dirname(place.dir), here: 'worker', nodes: () => [node] }) });
  const shown = await showPage(page, { page: told, where: settings, keep: keepPage }, PAGE_PORT);
  const door = openPage === undefined || openPage === 'off' ? null : await openDoor({ at: openPage, dir: place.dir, view, say });
  let renewing = false;
  const hello = (): WorkerHello => ({
    pid: process.pid,
    print,
    since_ms: since,
    alone,
    ready: view.ready,
    doing: view.doing,
    renewing,
    page: shown,
    opened: door?.now() ?? null,
    open_page: openPage ?? null,
    node,
    running: view.running,
    asking: view.asking,
  });
  const server: Server = await listenControl(place.socket, {
    hello,
    ticket: () => {
      if ('problem' in shown) throw new NectaryError('unavailable', shown.problem);
      return { ticket: tickets.give() };
    },
    reopen: () => {
      if (door === null) throw new NectaryError('state_conflict', 'this machine has no page for others, and so no password');
      return { code: door.reopen() };
    },
    // Answered first: whoever asked waits for the process to go, not for the socket.
    stop: () => void systemClock.after(20, stop),
    renew: () => {
      if (!alone) throw new NectaryError('state_conflict', 'it was not started by nectary worker start');
      renewing = true;
      systemClock.after(20, renew);
    },
  });
  return {
    page: shown,
    opened: door?.now() ?? null,
    close: async () => {
      await Promise.all([page.close(), door?.close()]);
      server.close();
      server.closeAllConnections();
      rmSync(place.socket, { force: true });
      letGo();
    },
  };
}
