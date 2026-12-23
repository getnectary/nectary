// What the node needs of the invitations its operator gives: whether one lets a key in, and which donors
// came by those of a project. Who keeps them, and where, is behind this.
//
// The token is a secret for as long as it is good: whoever shows it first gets in. So the node knows it by its
// hash only, until the moment it is shown.

import { sha256Hex, utf8, type KeyId } from '../protocol/index.ts';

/** A donor that came by an invitation of the project that asks. */
export interface Joined {
  /** The invitation's, `invitationId` of its token. */
  id: string;
  donor: KeyId;
  at_ms: number;
  /**
   * What the donor made from the code, for the project alone: the node cannot check it, and so cannot make
   * one up. Absent when the code had nothing to make it from.
   */
  proof?: string;
}

export interface Invitations {
  /** Why this one does not let that key in; null when it does, or already did. */
  refusal(id: string, key: KeyId): string | null;
  /** Lets the key in and uses the invitation up, both or neither. The same again changes nothing. */
  use(id: string, key: KeyId, proof: string | null): void;
  joined(project: KeyId): Joined[];
}

export function invitationId(token: string): string {
  return sha256Hex(utf8(token));
}

/** What a donor signs to come in by an invitation: it holds the key, and means this node. */
export function joinInput(token: string, origin: string): Uint8Array {
  return utf8(`nectary/join.v1\n${origin}\n${token}`);
}
