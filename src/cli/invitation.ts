// The code of an invitation, all that whoever gets it needs: where the node is, with its key when it made its own
// certificate, and a token that lets one key in, once. With a token it is a secret until it is used.
//
// One for a queen says no more: it gives access to the node. One for a worker names the queen it is to work for
// and carries a second secret, of that queen alone. The node never sees it: what the worker makes from it and its
// own key tells the queen that this key is the one that had the code, whatever the node says.

import { createHmac } from 'node:crypto';
import { readAddress } from '../worker/index.ts';
import { isLoopback } from '../node/index.ts';
import { isKeyId, sha256Hex, toBase64Url, utf8, type KeyId, type KeyPair } from '../protocol/index.ts';

/** With another number whoever reads a code knows that it cannot: read by the wrong names, one for a worker would pass for one for a queen. */
const CODE = 'nectary2.';
const OLDER = 'nectary1.';
const SECRET = /^[A-Za-z0-9_-]{43}$/;
export const DEFAULT_VALID_MS = 3_600_000;

export interface Invitation {
  node: string;
  /** Whom a worker is to work for. Missing: the code is for a queen, to connect. */
  queen?: KeyId;
  /** Lets in one key, once. Without it a person lets in the key that `nectary join` prints. */
  token?: string;
  secret?: string;
}

export function writeCode({ node, queen, token, secret }: Invitation): string {
  return CODE + Buffer.from(JSON.stringify({ node, queen, token, secret })).toString('base64url');
}

/** Throws with the reason when it is not a whole code. */
export function readCode(code: string): Invitation {
  if (code.startsWith(OLDER)) throw new Error('the Nectary that made this invitation is older than this one and must be updated: ask for a new line once it is');
  if (!code.startsWith(CODE)) throw new Error(`not an invitation: it starts with ${CODE}`);
  const cut = new Error('the invitation is cut or changed: copy it whole');
  let raw: Record<string, unknown> | null;
  try {
    raw = JSON.parse(Buffer.from(code.slice(CODE.length), 'base64url').toString('utf8')) as typeof raw;
  } catch {
    throw cut;
  }
  const { node, queen, token, secret } = raw ?? {};
  if (typeof node !== 'string' || (queen !== undefined && !isKeyId(queen)) || (queen === undefined && token === undefined)) throw cut;
  const isSecret = (value: unknown): value is string | undefined => value === undefined || (typeof value === 'string' && SECRET.test(value));
  if (!isSecret(token) || !isSecret(secret)) throw cut;
  const problem = urlProblem(node);
  if (problem !== null) throw new Error(`the invitation names a node that cannot be used: ${problem}`);
  return { node, ...(queen === undefined ? {} : { queen }), ...(token === undefined ? {} : { token }), ...(secret === undefined ? {} : { secret }) };
}

/** Why a worker or a bridge would not talk to a node at that URL; null when it would. */
export function urlProblem(text: string): string | null {
  if (!URL.canParse(text)) return `not a URL: ${text}`;
  try {
    readAddress(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const url = new URL(text);
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return null;
  return `${text}: https only, but for a node on this same machine`;
}

/** The queen's own secret of one of its invitations: made again from its key when needed, so kept nowhere. */
export function secretFor(queen: KeyPair, invitationId: string): string {
  return toBase64Url(Buffer.from(sha256Hex(queen.sign(utf8(`nectary/invitation-secret.v1\n${invitationId}`))), 'hex'));
}

/** The token of the invitation a queen gives at that request: the same each time, so that one asked for twice is one. */
export function tokenFor(queen: KeyPair, request: string): string {
  return toBase64Url(Buffer.from(sha256Hex(queen.sign(utf8(`nectary/invitation-token.v1\n${request}`))), 'hex'));
}

/** What the worker that holds the code shows the queen, through the node. */
export function proofOf(secret: string, worker: KeyId): string {
  return createHmac('sha256', secret).update(`nectary/joined.v1\n${worker}`).digest('base64url');
}

/** `30m`, `2h`, `3d`; null for anything else. */
export function validMs(text: string): number | null {
  const [, count, unit] = /^(\d{1,4})([mhd])$/.exec(text) ?? [];
  const ms = Number(count) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as 'm' | 'h' | 'd'];
  return ms > 0 ? ms : null;
}
