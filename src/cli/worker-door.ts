// The page of a machine that lends itself, for whoever owns it to open from another one: a server in a cupboard has no
// browser, and what its jobs ask waits for a word of its owner. Only when its owner said so, with a password and over TLS
// with a certificate the machine makes for itself.

import { join } from 'node:path';
import { Door, FrontServer } from '../node/index.ts';
import { NectaryError, sha256Hex, utf8 } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { loadSeed } from './common.ts';
import { workerFront, type WorkerPageView } from './worker-page.ts';
import { browserOf, DOOR_FILE, DoorFile } from './door-file.ts';
import { networkAddresses } from './service.ts';

/** On every address of the machine, beside the port of a node. */
export const OPEN_PAGE = '0.0.0.0:7444';

/** What is said of it: where it is and the code of the first visit, or why it is not there. */
export type Opened = { urls: string[]; code: string | null } | { problem: string };

export interface OpenDoor {
  now: () => Opened;
  /** The password is good no more. Gives the code that sets the next. */
  reopen: () => string;
  close: () => Promise<void>;
}

export interface DoorPlace {
  /** `host:port`, as its owner said. */
  at: string;
  /** Where its files are. */
  dir: string;
  view: WorkerPageView;
  say: (line: string) => void;
}

/** Never throws: a machine lends itself all the same with no page for others. */
export async function openDoor({ at, dir, view, say }: DoorPlace): Promise<OpenDoor> {
  const none = (problem: string): OpenDoor => ({
    now: () => ({ problem }),
    reopen: () => {
      throw new NectaryError('unavailable', problem);
    },
    close: () => Promise.resolve(),
  });
  const [, host, port] = /^([\w.-]+|\[[0-9a-f:.]+\]):(\d{1,5})$/i.exec(at) ?? [];
  if (host === undefined || Number(port) > 65_535) return none(`"open-page" takes <address>:<port> or off, not ${at}`);
  try {
    const file = new DoorFile(join(dir, DOOR_FILE));
    const door = new Door({
      of: { it: 'this machine', machine: 'that machine', page: 'nectary worker page' },
      clock: systemClock,
      random: systemRandom,
      kept: () => file.password,
      keep: (password) => file.keep(password),
      say,
    });
    const tls = browserOf(loadSeed(join(dir, 'page.key'), systemRandom), join(dir, 'browser.pem'));
    const server = new FrontServer({ page: workerFront(view, door, sha256Hex(utf8(tls.cert)).slice(0, 8)), tls, onProblem: say });
    const listens = await server.listen(Number(port), host);
    const everywhere = /^(0\.0\.0\.0|\[::\])$/.test(host) ? networkAddresses() : [host];
    const urls = (everywhere.length === 0 ? ['127.0.0.1'] : everywhere).map((one) => `https://${one}:${listens}`);
    return { now: () => ({ urls, code: door.code }), reopen: () => door.reopen(), close: () => server.close() };
  } catch (thrown) {
    return none(`its page for other machines cannot be at ${at}: ${(thrown as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'another program is there' : thrown instanceof Error ? thrown.message : String(thrown)}`);
  }
}

/** For a terminal of that machine. */
export function openedLines(opened: Opened): string[] {
  if ('problem' in opened) return [opened.problem];
  const { urls, code } = opened;
  return [
    `from another machine: ${urls.join('  or  ')}`,
    code === null ? '  it asks for its password; forgotten: nectary worker reset-password' : `  the first visit asks for this code, and sets the password: ${code}`,
    '  the browser warns once, since nobody but this machine vouches for its certificate: go on. If nothing opens, look at the firewall here',
  ];
}
