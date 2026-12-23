// The file of the keys a node lets in: read by the node that runs, changed by its page and by the setup
// commands, and by hand.

import { existsSync, readFileSync } from 'node:fs';
import type { Admitted, Role } from '../node/index.ts';
import { isKeyId, type KeyId } from '../protocol/index.ts';
import { writeJson } from './common.ts';

const LISTS = { project: 'projects', donor: 'donors' } as const;

/** The admitted keys as their file holds them. Throws, naming the first thing wrong. */
export function parseAdmitted(text: string): Admitted {
  const raw = JSON.parse(text) as { projects?: unknown; donors?: unknown } | null;
  const list = (name: 'projects' | 'donors'): KeyId[] => {
    const keys = raw?.[name];
    if (!Array.isArray(keys)) throw new Error(`"${name}" must be a list of key ids`);
    const bad = keys.find((key) => !isKeyId(key));
    if (bad !== undefined) throw new Error(`"${name}" holds what is not a key id: ${String(bad)}`);
    return keys as KeyId[];
  };
  return { projects: list('projects'), donors: list('donors') };
}

/**
 * Puts a key in the file, made if missing, or takes it out. True when that changed it. Throws, and
 * leaves the file as it is, when what it holds is not good: its owner may be in the middle of an edit.
 */
export function changeAdmitted(file: string, role: Role, key: KeyId, letIn: boolean): boolean {
  try {
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '{"projects":[],"donors":[]}';
    const keys = parseAdmitted(text)[LISTS[role]];
    if (keys.includes(key) === letIn) return false;
    writeJson(file, { ...(JSON.parse(text) as Record<string, unknown>), [LISTS[role]]: letIn ? [...keys, key] : keys.filter((other) => other !== key) });
    return true;
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
