// A node as `nectary node` starts it, with the file of its keys on disk and its page, over real HTTP and on
// a virtual clock.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { FileInvitations, parseAdmitted } from '../../src/cli/admitted.ts';
import { pageHtml } from '../../src/cli/pages.ts';
import { callPage, frontPage, pageServer, type NodeState, type PageParts } from '../../src/cli/node-page.ts';
import { Lately } from '../../src/cli/node-view.ts';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { HttpNodeLink } from '../../src/donor/index.ts';
import { Door, MemoryStore, Node, NodeServer, Tickets, type Admitted, type KeptPassword, type InvitationChange, type KeyChange, type PageServer } from '../../src/node/index.ts';
import type { KeyId } from '../../src/protocol/index.ts';
import { SeededRandom, T0, VirtualClock, type TestKey } from '../../src/testkit/index.ts';
import { openPage, type Browser } from './page-dom.ts';

export const TOKEN = 't'.repeat(43);
export const HTML = pageHtml('node-page.html');
/** The least work there is: what a real one costs is not what is tried here. */
export const CHEAP = { n: 2, r: 1, p: 1 };

const open: Array<NodeServer | PageServer> = [];
const dirs: string[] = [];

export async function closeAll(): Promise<void> {
  await Promise.all(open.splice(0).map((server) => server.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export interface WorldOptions {
  /** The keys were given as flags: there is no file. */
  flags?: true;
  maxCallsPerMinute?: number;
  publicUrl?: string;
  /** The page is at the node's own address too, behind a password; `told`: with the address other machines were told, null when none. */
  front?: { told: string | null; files?: Parameters<typeof frontPage>[3]; install?: string; /** Why its address cannot be told from the page, as with --public-url. */ fixed?: string };
  invitedOnly?: boolean;
  /** Hands out the program, with what curl is told of its certificates. */
  install?: { pins: string | null; keep?: (sha256: string, bytes: Uint8Array) => void };
  /** Started again over the files of another. */
  after?: { file: string; store: MemoryStore; clock: VirtualClock };
}

export async function world(admitted: Admitted, options: WorldOptions = {}) {
  let file = options.after?.file;
  if (file === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'nectary-page-'));
    dirs.push(dir);
    file = join(dir, 'admitted.json');
    writeFileSync(file, JSON.stringify(admitted));
  }
  const path = file;
  const listed = () => parseAdmitted(readFileSync(path, 'utf8'));
  let now = listed();
  const store = options.after?.store ?? new MemoryStore();
  const clock = options.after?.clock ?? new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(7));
  node.recover();
  node.admit(now);
  const said: string[] = [];
  const say = (line: string): void => void said.push(line);
  const takeUp = (): void => {
    now = listed();
    server.admit(now);
    node.admit(now);
  };
  const invitations = options.flags === true ? null : new FileInvitations({ file: path, clock, now: () => now, takeUp, say });
  const invitedOnly = options.invitedOnly ?? false;
  let kept: KeptPassword | null = null;
  const door = options.front === undefined ? null : new Door({ clock, random: new SeededRandom(9), kept: () => kept, keep: (password) => void (kept = password), say, cost: CHEAP });
  let told = options.front === undefined ? undefined : options.front.told;
  const parts: PageParts = {
    node,
    store,
    lately: new Lately(node, store),
    clock,
    address: {
      now: () => (told === undefined ? (options.publicUrl ?? url) : told),
      fixed: options.front === undefined ? 'given by a flag' : (options.front.fixed ?? null),
      tell: (origin) => {
        if (told === origin) return false;
        told = origin;
        server.answersAt(origin);
        return true;
      },
      ...(options.front?.install === undefined ? {} : { install: () => options.front?.install }),
    },
    admitted: () => now,
    file: options.flags === true ? null : path,
    invitations,
    invitedOnly,
    takeUp,
    say,
  };
  const server = new NodeServer({
    node,
    clock,
    random: new SeededRandom(8),
    admitted: now,
    invitedOnly,
    ...(options.install === undefined ? {} : { install: options.install }),
    ...(invitations === null ? {} : { invitations }),
    ...(options.maxCallsPerMinute === undefined ? {} : { maxCallsPerMinute: options.maxCallsPerMinute }),
    ...(door === null ? {} : { page: frontPage(parts, door, 'test', options.front?.files ?? (() => undefined)) }),
  });
  const url = await server.listen();
  const tickets = new Tickets(clock, new SeededRandom(10));
  const page = pageServer(parts, TOKEN, tickets, door);
  const at = await page.listen();
  open.push(server, page);
  const access = { url: at, token: TOKEN };
  return {
    parts,
    door,
    store,
    clock,
    node,
    url,
    at,
    file: path,
    said,
    access,
    listed,
    state: async () => (await callPage(access)) as NodeState,
    change: (action: KeyChange['action'], role: KeyChange['role'], key: KeyId) => callPage(access, '/keys', { action, role, key }),
    /** As the page lets in one that asked, under the name it gave. */
    letIn: (role: KeyChange['role'], key: KeyId, name: string) => callPage(access, '/keys', { action: 'let_in', role, key, name }),
    invite: (change: InvitationChange) => callPage(access, '/invitations', change),
    browser: (browser?: Browser) => openPage(HTML, `${at}/#${tickets.give()}`, browser),
    /** The page at the address of the node, as a browser of another machine opens it. */
    visit: (browser?: Browser, hash = '') => openPage(HTML, `${url}/${hash}`, browser),
    donor: (key: TestKey) => new HttpNodeLink({ url, key }),
    project: (key: TestKey) => new HttpProjectLink({ url, key }),
  };
}

export const refusal = (code: string) => expect.objectContaining({ code });
