// A login that an agent CLI keeps in a file and renews as it works, lent to one run in a container. The run gets a copy, in
// a folder of the job that is not its HOME and is not sent back. If the CLI renewed it, the old one may be worth
// nothing from then on: the new one is brought back to where the worker keeps it.
//
// The job can write in that folder. What is there afterwards is read as a stranger's: no link is followed, and only the
// same login renewed is taken for it.

import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { LoginFile } from './adapters/adapter.ts';

/** Where a run finds it, by the variable that its CLI reads. */
export const LOGIN_FOLDER = '/job/login';
/** The folder of the job, beside its own, that is there. What the CLI keeps of its session stays in it for a follow-up; the login does not. */
export const loginFolder = (jobDir: string): string => join(jobDir, 'login');

/** More than any login. */
const MAX_BYTES = 256 * 1024;

export class LentLogin {
  private readonly login: LoginFile;
  private readonly copy: string;
  private readonly lent: string;

  /** Throws when there is no login to lend. */
  constructor(login: LoginFile, folder: string) {
    this.login = login;
    this.lent = readFileSync(login.path, 'utf8');
    this.copy = join(folder, basename(login.path));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // Whatever an earlier turn left by that name, a link too, goes first.
    rmSync(this.copy, { recursive: true, force: true });
    writeFileSync(this.copy, this.lent, { mode: 0o600, flag: 'wx' });
  }

  /** What must not come out with the work. */
  get secrets(): string[] {
    return this.login.secrets(this.lent);
  }

  /**
   * Once nothing of the run is alive: takes the copy away and, if the CLI renewed it, puts the new one in the worker's
   * place. A login its owner made meanwhile is newer than either and stays. Returns what the renewed one adds to `secrets`.
   */
  takeBack(): string[] {
    const now = readCopy(this.copy);
    rmSync(this.copy, { recursive: true, force: true });
    if (now === null || now === this.lent || !this.login.renews(this.lent, now)) return [];
    if (readFileSync(this.login.path, 'utf8') === this.lent) {
      const beside = `${this.login.path}.new`;
      rmSync(beside, { force: true });
      writeFileSync(beside, now, { mode: 0o600, flag: 'wx' });
      renameSync(beside, this.login.path);
    }
    return this.login.secrets(now);
  }
}

function readCopy(path: string): string | null {
  let file: number;
  try {
    // Not blocking: a pipe by that name would be waited for.
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const { size } = fstatSync(file);
    return fstatSync(file).isFile() && size <= MAX_BYTES ? readFileSync(file, 'utf8') : null;
  } finally {
    closeSync(file);
  }
}
