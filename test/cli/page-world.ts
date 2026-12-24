// A node as `nectary node` starts it, with the file of its keys on disk and its page, over real HTTP and on
// a virtual clock.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { FileInvitations, parseAdmitted } from '../../src/cli/admitted.ts';
import { callPage, pageServer, type NodeState } from '../../src/cli/node-page.ts';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { HttpNodeLink } from '../../src/donor/index.ts';
import { MemoryStore, Node, NodeServer, type Admitted, type InvitationChange, type KeyChange, type PageServer } from '../../src/node/index.ts';
import type { KeyId } from '../../src/protocol/index.ts';
import { SeededRandom, T0, VirtualClock, type TestKey } from '../../src/testkit/index.ts';
import { openPage } from './page-dom.ts';

export const TOKEN = 't'.repeat(43);
export const HTML = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'cli', 'node-page.html'), 'utf8');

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
  invitedOnly?: boolean;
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
  const server = new NodeServer({
    node,
    clock,
    random: new SeededRandom(8),
    admitted: now,
    invitedOnly,
    ...(invitations === null ? {} : { invitations }),
    ...(options.maxCallsPerMinute === undefined ? {} : { maxCallsPerMinute: options.maxCallsPerMinute }),
  });
  const url = await server.listen();
  const page = pageServer(
    { node, store, clock, url: options.publicUrl ?? url, admitted: () => now, file: options.flags === true ? null : path, invitations, invitedOnly, takeUp, say },
    TOKEN,
  );
  const at = await page.listen();
  open.push(server, page);
  const access = { url: at, token: TOKEN };
  return {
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
    browser: () => openPage(HTML, `${at}/#${TOKEN}`),
    donor: (key: TestKey) => new HttpNodeLink({ url, key }),
    project: (key: TestKey) => new HttpProjectLink({ url, key }),
  };
}

export const refusal = (code: string) => expect.objectContaining({ code });
