// What a command does around its screen, whichever it is: reads its flags, tells whether somebody sits at a terminal, and
// has the terminal given back whatever ends the process.

import { parseArgs } from 'node:util';
import { fail, onCrash, onSignal } from '../common.ts';

export interface Wanted {
  /** Once, in bare text. */
  plain: boolean;
  /** Once, for a program. */
  json: boolean;
}

export function wanted(args: string[]): Wanted {
  try {
    const { values } = parseArgs({ args, options: { plain: { type: 'boolean', default: false }, json: { type: 'boolean', default: false } }, strict: true, allowPositionals: false });
    return values;
  } catch (error) {
    return fail((error instanceof Error ? error.message : String(error)).replaceAll('\n', ' '));
  }
}

type Drawing = typeof import('./draw.ts');

/** Null when this copy came without Ink: one that a node or a queen handed out has nothing but its own code. */
async function drawing(): Promise<Drawing | null> {
  try {
    return await import('./draw.ts');
  } catch (thrown) {
    if ((thrown as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return null;
    throw thrown;
  }
}

/** What draws the screen; null when it is to be said once and no more. `page`: what opens the page of the same. */
export async function drawer({ plain, json }: Wanted, page: string): Promise<Drawing | null> {
  const { stdin, stdout } = process;
  if (plain || json || stdout.isTTY !== true || stdin.isTTY !== true || process.env.TERM === 'dumb') return null;
  const ink = await drawing();
  if (ink === null) process.stderr.write(`this copy of nectary came without what draws the screen: here it is once. ${page} opens the page of the same\n`);
  return ink;
}

/** Whatever ends the process gives the terminal back first. */
export function guard(leave: () => void): () => void {
  const hungUp = (): void => {
    leave();
    process.exit(129);
  };
  onCrash(leave);
  onSignal(leave);
  process.on('SIGHUP', hungUp);
  process.on('exit', leave);
  return () => {
    process.off('SIGHUP', hungUp);
    process.off('exit', leave);
  };
}
