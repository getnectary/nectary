// What a machine has on its disk under the names `project` and `donor`: a key, a folder, a file of settings, a field in
// one. Each is taken up under its name of today once, before anything else reads it, and from then on it is there under
// that name alone. So nothing past this file knows of the others, and no key is ever made beside one that is there.
//
// Where both are there the one with the name of today counts, the other is left as it is, and that is said: which of two
// keys is the right one is for their owner to say.

import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { NectaryError } from '../protocol/index.ts';
import { hello, retire } from '../queen/index.ts';
import { alive, commandOf, hasSockets, placeIn } from './service.ts';

type Json = Record<string, unknown>;

/** The folder of the queen that every folder with none of its own works as. Not `queen`: that is of the service, which may be deleted and loses nothing. */
export const QUEEN_FOLDER = 'queen-key';

const FOLDERS: Record<string, string> = { donor: 'worker', project: QUEEN_FOLDER };
const FILES: Record<string, string> = { 'donor.key': 'worker.key', 'donor.json': 'worker.json', 'donor.log': 'worker.log', 'project.key': 'queen.key' };

/** A field by its place, `*` for each of a list or of a record, and what it is called there. */
type Field = [at: string[], old: string, now: string];

const POLICY: Field[] = [
  [[], 'projects', 'queens'],
  [['grants', '*'], 'project', 'queen'],
];
const ADMITTED: Field[] = [
  [[], 'projects', 'queens'],
  [[], 'donors', 'workers'],
  [['invitations', '*'], 'project', 'queen'],
  [['invitations', '*', 'used'], 'donor', 'key'],
];
const CONFIG: Field[] = [[[], 'donors', 'workers']];

const told = new Set<string>();

function tellOnce(line: string): void {
  if (told.has(line)) return;
  told.add(line);
  process.stderr.write(`${line}\n`);
}

/** Whether something is there to be kept: a folder with nothing in it holds no key. */
function isThere(path: string): boolean {
  try {
    return !statSync(path).isDirectory() || readdirSync(path).length > 0;
  } catch (thrown) {
    // Another command that started at the same moment may move it while it is looked at.
    if ((thrown as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw thrown;
  }
}

/** In one step, so that whoever looks meanwhile finds it whole under one name or the other. Done twice, the second finds nothing to do. */
function move(from: string, to: string): void {
  if (!isThere(from)) return;
  if (isThere(to)) {
    // Looked at again: another command may have moved it between the one look and the other.
    if (isThere(from)) tellOnce(`${from} is not used: ${to} is there too, and is the one that counts`);
    return;
  }
  try {
    if (existsSync(to)) rmdirSync(to);
    renameSync(from, to);
  } catch (thrown) {
    // Another command that started at the same moment did it.
    if (!existsSync(from) && existsSync(to)) return;
    throw new NectaryError('forbidden', `${from} cannot be moved to ${to}, where it is looked for: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  }
}

/** Changes the fields of one JSON file where they are. One that cannot be read is left to whoever reads it, who says what is wrong. */
function changeFile(path: string, change: (raw: Json) => Json): void {
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return;
  }
  if (!isRecord(raw)) return;
  const next = change(raw);
  if (JSON.stringify(next) === JSON.stringify(raw)) return;
  // The file itself, where the name is a link to it, with the rights its owner gave it.
  const real = realpathSync(path);
  const temp = `${real}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: statSync(real).mode & 0o777 });
    // One that somebody changed since is taken up as they left it, by the next that starts.
    if (readFileSync(real, 'utf8') === text) renameSync(temp, real);
  } catch (thrown) {
    throw new NectaryError('forbidden', `${path} has fields by names that are not read, and cannot be written: ${thrown instanceof Error ? thrown.message : String(thrown)}. In it, "project" is now "queen", "projects" "queens" and "donors" "workers"`);
  } finally {
    rmSync(temp, { force: true });
  }
}

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function withField(value: unknown, [at, old, now]: Field, path: string): unknown {
  const [step, ...rest] = at;
  if (step === '*' && Array.isArray(value)) return value.map((one) => withField(one, [rest, old, now], path));
  if (!isRecord(value)) return value;
  if (step !== undefined) return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, step === '*' || step === name ? withField(one, [rest, old, now], path) : one]));
  if (!Object.hasOwn(value, old)) return value;
  if (Object.hasOwn(value, now)) {
    tellOnce(`"${old}" in ${path} is not used: "${now}" is there too, and is the one that counts`);
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [name === old ? now : name, one]));
}

const changeFields = (path: string, fields: Field[]): void => changeFile(path, (raw) => fields.reduce<unknown>((now, field) => withField(now, field, path), raw) as Json);

/** The policy of a worker, wherever its owner keeps it. */
export const takeUpPolicy = (path: string): void => changeFields(path, POLICY);

/** The keys a node lets in, wherever they are kept. */
export const takeUpAdmitted = (path: string): void => changeFields(path, ADMITTED);

/** A key file that is looked for by its name of today, and is there by the other. */
export function takeUpKey(path: string): void {
  const old = Object.keys(FILES).find((name) => FILES[name] === basename(path));
  if (old !== undefined) move(join(dirname(path), old), path);
}

/** The folder of a queen, `.nectary` of some folder or that of the home. */
export function takeUpQueen(dir: string): void {
  takeUpKey(join(dir, 'queen.key'));
  changeFields(join(dir, 'bridge.json'), CONFIG);
}

/**
 * Where what `path` names is now: a flag somebody has in a script, or in the settings of another program, still says the
 * name it had. Only one that is there is answered in its place.
 */
export function nowAt(path: string): string {
  if (existsSync(path)) return path;
  const parts = path.split(sep);
  const file = FILES[parts.at(-1)!];
  const folder = parts.findLastIndex((part) => FOLDERS[part] !== undefined);
  const inFolder = folder < 0 ? parts : parts.with(folder, FOLDERS[parts[folder]!]!);
  const withFile = (all: string[]): string[] => (file === undefined ? all : all.with(-1, file));
  return [withFile(parts), inFolder, withFile(inFolder)].map((all) => all.join(sep)).find((other) => other !== path && existsSync(other)) ?? path;
}

/**
 * The process of a worker that was started under the other name and still runs, or null. What it does it writes in the
 * folder it was started with, so that folder is not moved from under it.
 */
export function olderWorker(home: string): number | null {
  const { running } = placeIn(home, 'donor');
  let pid: unknown;
  try {
    ({ pid } = JSON.parse(readFileSync(running, 'utf8')) as { pid?: unknown });
  } catch {
    return null;
  }
  return typeof pid === 'number' && alive(pid) && /\b(worker|donor)\b/.test(commandOf(pid)) ? pid : null;
}

/** All that a home has, before a command reads any of it. */
export async function takeUpHome(home: string): Promise<void> {
  if (existsSync(join(home, 'project')) && hasSockets()) {
    // The service that runs has the journal of that folder open. Each command that needs one starts another.
    const { socket } = placeIn(home, 'queen');
    if ((await hello(socket).catch(() => null)) !== null) await retire(socket);
  }
  const shared = join(home, QUEEN_FOLDER);
  move(join(home, 'project'), shared);
  takeUpQueen(shared);
  const service = join(home, 'queen');
  move(join(service, 'projects.json'), join(service, 'queens.json'));
  changeFile(join(service, 'queens.json'), (raw) => (Array.isArray(raw.dirs) ? { ...raw, dirs: [...new Set(raw.dirs.map((dir) => (dir === join(home, 'project') ? shared : dir)))] } : raw));
  takeUpAdmitted(join(home, 'node', 'admitted.json'));
  if (olderWorker(home) === null) takeUpWorker(home);
}

function takeUpWorker(home: string): void {
  const [old, dir] = [join(home, 'donor'), join(home, 'worker')];
  move(old, dir);
  for (const name of ['donor.key', 'donor.json', 'donor.log']) move(join(dir, name), join(dir, FILES[name]!));
  // The flags it was last started with name files of the folder in full.
  const moved = (value: unknown): unknown => {
    if (typeof value !== 'string' || !(value === old || value.startsWith(`${old}${sep}`))) return value;
    const now = `${dir}${value.slice(old.length)}`;
    return now === join(dir, 'donor.key') ? join(dir, 'worker.key') : now;
  };
  changeFile(join(dir, 'worker.json'), (raw) => Object.fromEntries(Object.entries(raw).map(([name, value]) => [name, moved(value)])));
  takeUpPolicy(join(dir, 'policy.json'));
}
