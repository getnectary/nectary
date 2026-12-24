// The line for one machine that is to work for a project: what `nectary invite donor` prints, and what the page of the
// machine that sends work gives. It is made there and nowhere else: whom a donor works for is for the project to say.

import { join } from 'node:path';
import { HttpProjectLink } from '../bridge/index.ts';
import { invitationId, isLoopback } from '../node/index.ts';
import { NectaryError, utf8, type KeyPair } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { loadKey } from './common.ts';
import { installLine, installScript, PINS, programHere } from './install.ts';
import { DEFAULT_VALID_MS, secretFor, tokenFor, urlProblem, writeCode } from './invitation.ts';
import { givenIn, noteGiven, takeBack, type GivenRow } from './joined.ts';

export interface LendRequest {
  /** The folder of the project. */
  dir: string;
  key: KeyPair;
  /** By which the project itself reaches the node. */
  node: string;
  /** By which the other machine is to reach it. */
  shown: string;
  /** Names this request: the same one again gives the same line, and no second invitation. */
  request: string;
  forMs: number;
  name?: string | undefined;
}

export interface LendLine {
  id: string;
  code: string;
  /** What goes before the code on a machine that has nothing of Nectary; null when the node hands out no program. */
  install: string | null;
  until_ms: number;
  /** No other machine reaches the node by the address that the code has. */
  alone: boolean;
}

/** Throws a `NectaryError` when the node does not take it: whoever used the line would not be let in. */
export async function lendLine({ dir, key, node, shown, request, forMs, name }: LendRequest): Promise<LendLine> {
  const problem = urlProblem(shown);
  if (problem !== null) throw new NectaryError('bad_request', problem);
  const link = new HttpProjectLink({ url: node, key });
  const install = await installFrom(link, shown);
  const token = tokenFor(key, request);
  const id = invitationId(token);
  // Before the node: one it gave and nobody noted would let in a donor that is never looked for.
  const until = noteGiven(dir, { id, until_ms: systemClock.nowMs() + forMs, ...(name === undefined ? {} : { name }) });
  await link.invite(id, forMs, name);
  return {
    id,
    code: writeCode({ node: shown, project: key.id, token, secret: secretFor(key, id) }),
    install,
    until_ms: until,
    alone: isLoopback(new URL(shown).hostname),
  };
}

/**
 * The program that a machine with nothing is to get is this one, and the node only carries it: it is given the program
 * and its script, and the line names the script by its sum. A node that would hand out another is found out by the line,
 * before anything runs. What the node says of its certificates goes in that line, which somebody pastes in a shell: only
 * what can be nothing else. Null: the node hands out nothing for others, or what it says cannot go in a line.
 */
async function installFrom(link: HttpProjectLink, shown: string): Promise<string | null> {
  let told: unknown;
  try {
    told = await link.session.call({ method: 'GET', path: '/v1/install' });
  } catch (thrown) {
    if (thrown instanceof NectaryError && thrown.code === 'not_found') return null;
    throw thrown;
  }
  const { pins, keeps } = (told ?? {}) as { pins?: unknown; keeps?: unknown };
  if (keeps !== true || (pins !== null && (typeof pins !== 'string' || !PINS.test(pins)))) return null;
  const program = programHere();
  const script = installScript(shown, pins, program);
  const line = installLine(shown, pins, script.sha256);
  if (line === null) return null;
  // Each time: the node may have let go of them since, and a line that finds nothing there helps nobody.
  await link.session.call({ method: 'PUT', path: `/v1/install/${program.sha256}`, body: program.bytes });
  await link.session.call({ method: 'PUT', path: `/v1/install/${script.sha256}`, body: utf8(script.text) });
  return line;
}

/** What a page does with the lines of one project. */
export interface Lines {
  /** The same request again gives the same line. */
  invite(request: string, name: string | undefined): Promise<LendLine>;
  /** Has the project take nobody by that invitation. */
  takeBack(id: string): void;
  invitations(): GivenRow[];
}

/** `shown`: asked each time, since a node may be told another address while the page is open. */
export const linesOf = (dir: string, node: string, shown: () => string): Lines => ({
  invite: (request, name) => lendLine({ dir, key: loadKey(join(dir, 'project.key'), systemRandom), node, shown: shown(), request, forMs: DEFAULT_VALID_MS, name }),
  takeBack: (id) => {
    if (takeBack(dir, id) === null) throw new NectaryError('not_found', 'no such invitation of this project');
  },
  invitations: () => givenIn(dir, systemClock.nowMs()),
});
