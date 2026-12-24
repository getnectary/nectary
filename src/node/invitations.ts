// What the node needs of invitations: whether one lets a key in, and which donors came by those of a project.
// Who keeps them, and where, is behind this.
//
// The operator gives those that let a project in. Those for donors are given by the projects, each for its own:
// to come in to the node is all that either gives. Whom a project sends work to, and for whom a donor works, is
// between the two of them, and the node has no say in it.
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

export interface NewInvitation {
  /** `invitationId` of the token, which stays with who gives it. */
  id: string;
  /** The project whose donor it lets in; null: it lets in a project. */
  project: KeyId | null;
  for_ms: number;
  /** What whoever comes by it is called at this node. */
  name?: string;
}

export interface Invitations {
  /** True when it is new: the same one again changes nothing. */
  give(invitation: NewInvitation): boolean;
  /** Why this one does not let that key in; null when it does, or already did. */
  refusal(id: string, key: KeyId): string | null;
  /** Lets the key in and uses the invitation up, both or neither. The same again changes nothing. */
  use(id: string, key: KeyId, proof: string | null): void;
  joined(project: KeyId): Joined[];
}

/** The longest an invitation may be good for. */
export const MAX_INVITATION_MS = 30 * 24 * 3_600_000;

/** Of a machine or of who sends work: it is shown on screens of others, so letters, digits and `.` `_` `-` only. */
export const NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,39}$/u;

export function invitationId(token: string): string {
  return sha256Hex(utf8(token));
}

/** What is signed to come in by an invitation: its sender holds the key, and means this node. */
export function joinInput(token: string, origin: string): Uint8Array {
  return utf8(`nectary/join.v1\n${origin}\n${token}`);
}
