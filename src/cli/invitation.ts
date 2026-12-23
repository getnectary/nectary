// The code of an invitation: where the node is and which project asks, and when it is for one machine, the
// token that lets that machine in to the node. With a token it is a secret until it is used.
//
// It may carry a second secret, of the project alone. The node never sees it: what the donor makes from it and
// its own key tells the project that this key is the one that had the code, whatever the node says.

import { createHmac } from 'node:crypto';
import { isLoopback } from '../node/index.ts';
import { isKeyId, sha256Hex, toBase64Url, utf8, type KeyId, type KeyPair } from '../protocol/index.ts';

const CODE = 'nectary1.';
const SECRET = /^[A-Za-z0-9_-]{43}$/;
export const DEFAULT_VALID_MS = 3_600_000;

export interface Invitation {
  node: string;
  project: KeyId;
  /** Lets in one machine, once. Without it a person lets in the key that `nectary join` prints. */
  token?: string;
  secret?: string;
}

export function writeCode({ node, project, token, secret }: Invitation): string {
  return CODE + Buffer.from(JSON.stringify({ node, project, token, secret })).toString('base64url');
}

/** Throws with the reason when it is not a whole code. */
export function readCode(code: string): Invitation {
  if (!code.startsWith(CODE)) throw new Error(`not an invitation: it starts with ${CODE}`);
  const cut = new Error('the invitation is cut or changed: copy it whole');
  let raw: Record<string, unknown> | null;
  try {
    raw = JSON.parse(Buffer.from(code.slice(CODE.length), 'base64url').toString('utf8')) as typeof raw;
  } catch {
    throw cut;
  }
  const { node, project, token, secret } = raw ?? {};
  if (typeof node !== 'string' || !isKeyId(project)) throw cut;
  const isSecret = (value: unknown): value is string | undefined => value === undefined || (typeof value === 'string' && SECRET.test(value));
  if (!isSecret(token) || !isSecret(secret)) throw cut;
  const problem = urlProblem(node);
  if (problem !== null) throw new Error(`the invitation names a node that cannot be used: ${problem}`);
  return { node, project, ...(token === undefined ? {} : { token }), ...(secret === undefined ? {} : { secret }) };
}

/** Why a donor or a bridge would not talk to a node at that URL; null when it would. */
export function urlProblem(text: string): string | null {
  if (!URL.canParse(text)) return `not a URL: ${text}`;
  const url = new URL(text);
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return null;
  return `${text}: https only, but for a node on this same machine`;
}

/** The project's own secret of one of its invitations: made again from its key when needed, so kept nowhere. */
export function secretFor(project: KeyPair, invitationId: string): string {
  return toBase64Url(Buffer.from(sha256Hex(project.sign(utf8(`nectary/invitation-secret.v1\n${invitationId}`))), 'hex'));
}

/** What the donor that holds the code shows the project, through the node. */
export function proofOf(secret: string, donor: KeyId): string {
  return createHmac('sha256', secret).update(`nectary/joined.v1\n${donor}`).digest('base64url');
}

/** `30m`, `2h`, `3d`; null for anything else. */
export function validMs(text: string): number | null {
  const [, count, unit] = /^(\d{1,4})([mhd])$/.exec(text) ?? [];
  const ms = Number(count) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as 'm' | 'h' | 'd'];
  return ms > 0 ? ms : null;
}
