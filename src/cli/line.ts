// The jobs at a glance for an agent's status line, which runs this again and again: what the node
// said less than a few seconds ago is shown as it was, a slow node is not waited for, and nothing
// is printed when no job is open. It never fails: a status line is no place for an error.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openWords, type Bridge, type OpenMark } from '../bridge/index.ts';
import type { Clock } from '../ports.ts';

export const FRESH_MS = 3_000;
export const PATIENCE_MS = 1_500;
/** The mark is a shortcut. Read from the start now and then, so a node made anew is not misread for ever. */
const MARK_LASTS_MS = 10 * 60_000;

interface Saved {
  at_ms: number;
  mark_from_ms: number;
  mark: OpenMark;
  text: string;
}

export async function statusLine(bridge: Pick<Bridge, 'open'>, dir: string, clock: Clock): Promise<string> {
  const path = join(dir, 'line.json');
  const saved = read(path);
  const now = clock.nowMs();
  const age = saved === null ? Infinity : now - saved.at_ms;
  if (saved !== null && age >= 0 && age < FRESH_MS) return saved.text;
  const usable = saved !== null && now - saved.mark_from_ms < MARK_LASTS_MS ? saved : null;
  let cancel: () => void = () => undefined;
  const late = new Promise<null>((resolve) => {
    cancel = clock.after(PATIENCE_MS, () => resolve(null));
  });
  const answer = await Promise.race([bridge.open(usable?.mark).catch(() => null), late]);
  cancel();
  if (answer === null) {
    // Said only when jobs were open: a node that is off is no news to someone not using it.
    if (saved === null || saved.text === '') return '';
    return `${AWAY}\n${saved.text}`;
  }
  const text = answer.jobs.length === 0 ? '' : openWords(answer.jobs);
  const next: Saved = { at_ms: now, mark_from_ms: usable?.mark_from_ms ?? now, mark: answer.mark, text };
  try {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    renameSync(temp, path);
  } catch {
    // Without the file the next call asks the node again.
  }
  return text;
}

const AWAY = 'the Nectary node does not answer; as of its last word:';

function read(path: string): Saved | null {
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Saved;
    return typeof saved.text === 'string' && typeof saved.at_ms === 'number' && Array.isArray(saved.mark?.open) ? saved : null;
  } catch {
    return null;
  }
}
