// The code of `nectary invite`: where the node is and which project asks. No secret, and it lets nobody in.

import { isLoopback } from '../node/index.ts';
import { isKeyId, type KeyId } from '../protocol/index.ts';

const CODE = 'nectary1.';

export interface Invitation {
  node: string;
  project: KeyId;
}

export function writeCode({ node, project }: Invitation): string {
  return CODE + Buffer.from(JSON.stringify({ node, project })).toString('base64url');
}

/** Throws with the reason when it is not a whole code. */
export function readCode(code: string): Invitation {
  if (!code.startsWith(CODE)) throw new Error(`not an invitation: it starts with ${CODE}`);
  let raw: { node?: unknown; project?: unknown } | null;
  try {
    raw = JSON.parse(Buffer.from(code.slice(CODE.length), 'base64url').toString('utf8')) as typeof raw;
  } catch {
    throw new Error('the invitation is cut or changed: copy it whole');
  }
  if (typeof raw?.node !== 'string' || typeof raw.project !== 'string' || !isKeyId(raw.project)) throw new Error('the invitation is cut or changed: copy it whole');
  const problem = urlProblem(raw.node);
  if (problem !== null) throw new Error(`the invitation names a node that cannot be used: ${problem}`);
  return { node: raw.node, project: raw.project };
}

/** Why a donor or a bridge would not talk to a node at that URL; null when it would. */
export function urlProblem(text: string): string | null {
  if (!URL.canParse(text)) return `not a URL: ${text}`;
  const url = new URL(text);
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return null;
  return `${text}: https only, but for a node on this same machine`;
}
