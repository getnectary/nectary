// The pages of one machine as one thing: what it sends, the node, what it lends. Each says in its head which of the others
// there are, and hands over a way in to them, so that a browser let in to one goes to the rest with nothing to type.
//
// They are pages of the same user of the same machine, who could as well run the command that opens each. A page that is
// open to a network hands over nothing: whoever has its password was let in to that one alone.

import { z } from 'zod';
import { readAddress } from '../worker/index.ts';
import { pageJson, parseWire, type PageAnswer, type PageAsk } from '../node/index.ts';
import { NectaryError } from '../protocol/index.ts';
import { hello, ticketFor } from '../queen/index.ts';
import { systemClock } from '../runtime/index.ts';
import { askControl } from './control.ts';
import type { WorkerHello } from './worker-desk.ts';
import { accessOf, callPage } from './node-page.ts';
import { hasSockets, placeIn } from './service.ts';
import { isNodeHere } from './setup.ts';

export const PLACES = ['queen', 'node', 'worker'] as const;
export type PlaceName = (typeof PLACES)[number];

/** One that is stuck must not hold the page that asks for it. */
const PATIENCE_MS = 1_500;

const GoSchema = z.object({ to: z.enum(PLACES), url: z.string().min(1).max(300) }).strict();

interface Other {
  name: PlaceName;
  url: string;
  /** An address that lets a browser in, good once; the bare one where it is not ours to give. */
  way: () => Promise<string>;
}

export interface PlacesOptions {
  home: string;
  /** The page that asks. */
  here: PlaceName;
  /** The nodes that this machine works through. */
  nodes?: () => string[];
}

/** Answers what the head of a page asks; undefined: it was not that. */
export type Places = (call: string, ask: PageAsk) => Promise<PageAnswer | undefined>;

export function placesOf({ home, here, nodes = () => [] }: PlacesOptions): Places {
  const look = async (): Promise<Other[]> => {
    const found = await Promise.all([here === 'queen' ? [] : soon(queenOf(home)), here === 'node' ? [] : soon(nodesOf(home, nodes())), here === 'worker' ? [] : soon(workerOf(home))]);
    return found.flat();
  };
  return async (call, ask) => {
    if (call === 'GET /places') return pageJson({ places: (await look()).map(({ name, url }) => ({ name, url })) });
    if (call !== 'POST /go') return undefined;
    const { to, url } = parseWire(GoSchema, 'way', await ask.body());
    const other = (await look()).find((one) => one.name === to && one.url === url);
    if (other === undefined) throw new NectaryError('not_found', 'that page does not answer now');
    return pageJson({ address: await other.way() });
  };
}

async function queenOf(home: string): Promise<Other[]> {
  if (!hasSockets()) return [];
  const { socket } = placeIn(home, 'queen');
  const there = await hello(socket);
  if (there === null || !('url' in there.page)) return [];
  const { url } = there.page;
  return [{ name: 'queen', url, way: async () => `${url}/#${(await ticketFor(socket)).ticket}` }];
}

async function workerOf(home: string): Promise<Other[]> {
  if (!hasSockets()) return [];
  const { socket } = placeIn(home, 'worker');
  const there = await askControl<WorkerHello>(socket, 'hello');
  if (there === null || !('url' in there.page)) return [];
  const { url } = there.page;
  return [{ name: 'worker', url, way: async () => `${url}/#${(await askControl<{ ticket: string }>(socket, 'ticket'))?.ticket ?? ''}` }];
}

/** That of the node of this machine, let in; and those of the others it works through, which ask for their password. */
async function nodesOf(home: string, nodes: string[]): Promise<Other[]> {
  const access = accessOf(home);
  const own = access !== null && (await callPage(access).then(() => true, () => false)) ? access : null;
  const ours: Other[] = own === null ? [] : [{ name: 'node', url: own.front ?? own.url, way: async () => `${own.front ?? own.url}/#${((await callPage(own, '/ticket', {})) as { ticket: string }).ticket}` }];
  const far = [...new Set(nodes.filter((node) => !isNodeHere(home, node)).map((node) => readAddress(node).url))].filter((url) => url.startsWith('https:'));
  return [...ours, ...far.map((url): Other => ({ name: 'node', url, way: async () => url }))];
}

/** What it finds in time; one that does not answer is not there. */
async function soon(looking: Promise<Other[]>): Promise<Other[]> {
  let cancel: () => void = () => undefined;
  const late = new Promise<Other[]>((resolve) => (cancel = systemClock.after(PATIENCE_MS, () => resolve([]))));
  try {
    return await Promise.race([looking.catch(() => []), late]);
  } finally {
    cancel();
  }
}
