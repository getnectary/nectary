// Keeps a login that had to go into a container from coming out with the job's work. It looks for the
// secret as it is, in base64, in hex, and for a long piece of it: what an agent does by accident, or when
// a text it read asks for its keys. One that sets out to disguise the secret can: a login goes in only
// for projects the donor's owner trusts that far.

import type { Workspace } from './runner.ts';

/** Shorter than this, a "secret" would be found in any text. */
const MIN_CHARS = 12;
const PIECE_CHARS = 24;
const MASK = '[secret of the worker]';

export class SecretGuard {
  /** Longest first, so the whole is masked before a piece of it. */
  private readonly needles: string[];
  private readonly longest: number;

  constructor(secrets: Iterable<string>) {
    const needles = new Set<string>();
    for (const secret of secrets) {
      if (secret.length < MIN_CHARS) continue;
      const bytes = Buffer.from(secret);
      needles.add(secret).add(bytes.toString('base64').replace(/=+$/, '')).add(bytes.toString('hex'));
      // Cut in two lines, it is still found.
      if (secret.length >= 2 * PIECE_CHARS) needles.add(secret.slice(0, PIECE_CHARS)).add(secret.slice(-PIECE_CHARS));
    }
    this.needles = [...needles].sort((a, b) => b.length - a.length);
    this.longest = this.needles[0]?.length ?? 0;
  }

  mask(text: string): string {
    return this.needles.reduce((left, needle) => left.replaceAll(needle, MASK), text);
  }

  isIn(text: string): boolean {
    return this.needles.some((needle) => text.includes(needle));
  }

  /**
   * The first file of `out/` that has a secret, in its name or inside; null when none does. Read in
   * pieces, and not at all past `maxBytes` in all: then no file is sent.
   */
  fileWith(workspace: Workspace, maxBytes: number): string | null {
    const files = workspace.listOut();
    if (files.reduce((sum, { size }) => sum + size, 0) > maxBytes) return null;
    for (const { name } of files) {
      if (this.isIn(name)) return this.mask(name);
      let before = '';
      for (const piece of workspace.openOut(name)?.read() ?? []) {
        // One character a byte, whatever the file holds.
        const text = before + Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength).toString('latin1');
        if (this.isIn(text)) return name;
        before = this.longest > 1 ? text.slice(1 - this.longest) : '';
      }
    }
    return null;
  }
}
