// `node src/cli/image.ts build [--policy policy.json]`   builds the general image and puts it first in the policy
// `node src/cli/image.ts save <file> [--policy ...]`     writes the policy's general image to a file
// `node src/cli/image.ts load <file> [--policy ...]`     takes one from such a file, and puts it first in the policy
// The general image is what a command job runs in when it names none: images/general/Dockerfile. It is
// built on each worker and published nowhere. The worker does `build` by itself when it starts, if the image
// is missing or the Dockerfile is newer. That takes minutes, so it goes on behind the work: until it is there, a job
// that names none runs in a small image that is there in seconds. A running worker takes an edited policy up by itself.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_RELAY_IMAGE, dockerProblem, parsePolicy, type Policy } from '../worker/index.ts';
import { MAX_IMAGE_NOTES } from '../node/index.ts';
import { fail, isMain } from './common.ts';
import { takeUpPolicy } from './old-names.ts';

const NAME = 'nectary-general';
/** The one that ties a job to the worker's proxy: a machine that lends itself needs it anyway, and it comes in seconds. */
const SMALL = DEFAULT_RELAY_IMAGE;
export const SMALL_NOTES = 'small: Alpine with node 24 and npm; no compiler, git nor python';
const FOLDER = fileURLToPath(new URL('../../images/general', import.meta.url));

interface Image {
  /** As the policy names it: name@sha256:digest. */
  pinned: string;
  digest: string;
  version: string;
  /** What it carries, in its own words. */
  words: string;
  arch: string;
}

export interface ImageCommand {
  policy: string;
  say: (line: string) => void;
  docker?: string;
  folder?: string;
}

type Docker = (args: string[], show?: boolean) => string;

function dockerOf({ docker = 'docker' }: ImageCommand): Docker {
  return (args, show = false) => {
    const ran = spawnSync(docker, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', show ? 'inherit' : 'pipe'] });
    if (ran.error !== undefined) throw new Error(`cannot run ${docker}: ${ran.error.message}`);
    if (ran.status !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed${show ? '' : `: ${ran.stderr.trim()}`}`);
    return ran.stdout.trim();
  };
}

function inspect(docker: Docker, name: string): Image {
  const [found] = JSON.parse(docker(['image', 'inspect', name])) as Array<{ RepoDigests?: string[]; Architecture?: string; Config?: { Labels?: Record<string, string> | null } }>;
  const version = found?.Config?.Labels?.['nectary.general'];
  if (version === undefined || !/^\d{1,9}$/.test(version)) throw new Error(`${name} is not a general image: it has no label nectary.general with a number`);
  const pinned = found?.RepoDigests?.find((digest) => digest.startsWith(`${NAME}@sha256:`));
  if (pinned === undefined) throw new Error(`docker gives ${name} no digest: it is not using the containerd image store. Turn that on in its settings`);
  return { pinned, digest: pinned.slice(pinned.indexOf('@') + 1), version, words: found?.Config?.Labels?.['nectary.notes'] ?? '', arch: found?.Architecture ?? '' };
}

const short = (image: Image): string => image.digest.slice('sha256:'.length, 'sha256:'.length + 12);

/**
 * How the tags of one worker end, known by its policy. A machine may have several workers, and docker keeps an
 * image while a tag names it: each worker has a tag of its own on the image it uses, and takes away no other's.
 */
const ownEnd = (policy: string): string => `-${createHash('sha256').update(realpathSync(policy)).digest('hex').slice(0, 8)}`;
const ownTag = (image: Image, policy: string): string => `${NAME}:${image.version}-${short(image)}${ownEnd(policy)}`;

/** Gives the image under `from`, a tag of the moment, this worker's own tag in its place. */
function keep(docker: Docker, from: string, image: Image, policy: string): void {
  docker(['tag', from, ownTag(image, policy)]);
  docker(['image', 'rm', from]);
}

export function buildImage(command: ImageCommand): void {
  const docker = dockerOf(command);
  readPolicy(command.policy);
  // No provenance: it holds the time of the build, and the same image would have another digest each time.
  // Only while it is being built: an image in use is never under a tag that moves.
  const made = `${NAME}:new${ownEnd(command.policy)}`;
  docker(['build', '--provenance=false', '--sbom=false', '--tag', made, command.folder ?? FOLDER], true);
  const image = inspect(docker, made);
  keep(docker, made, image, command.policy);
  adopt(docker, image, command);
}

export function saveImage(file: string, command: ImageCommand): void {
  const docker = dockerOf(command);
  const pinned = generalIn(readPolicy(command.policy))[0];
  if (pinned === undefined) throw new Error(`${command.policy} lists no general image: run build first`);
  const image = inspect(docker, pinned);
  // The file goes to other workers: it carries a tag that is nobody's.
  const passed = `${NAME}:saved-${short(image)}`;
  docker(['tag', pinned, passed]);
  try {
    docker(['save', '--output', file, passed], true);
  } finally {
    docker(['image', 'rm', passed]);
  }
  command.say(`${file}: general ${image.version}, ${image.digest}, for ${image.arch} machines`);
}

export function loadImage(file: string, command: ImageCommand): void {
  const docker = dockerOf(command);
  readPolicy(command.policy);
  const said = docker(['load', '--input', file]);
  const name = new RegExp(`^Loaded image: (${NAME}:\\S+)$`, 'm').exec(said)?.[1];
  if (name === undefined) throw new Error(`${file} holds no general image; docker says: ${said}`);
  const image = inspect(docker, name);
  const here = docker(['version', '--format', '{{.Server.Arch}}']);
  if (image.arch !== here) {
    docker(['image', 'rm', name]);
    throw new Error(`the image is for ${image.arch} machines and this one is ${here}: build it here instead`);
  }
  keep(docker, name, image, command.policy);
  adopt(docker, image, command);
}

/**
 * What a worker does before it takes work: sees that a job that names no image has one to run in. `problem`: why there
 * is none. `behind`: the general image is missing, or older than the Dockerfile, and is still to be built.
 */
export async function readyImages(command: ImageCommand): Promise<{ problem: string | null; behind: boolean }> {
  const NOTHING = { problem: null, behind: false };
  let raw: RawPolicy;
  let policy: Policy;
  try {
    raw = readPolicy(command.policy);
    policy = parsePolicy(raw);
  } catch {
    // Whoever reads the policy next says what is wrong with it.
    return NOTHING;
  }
  const wanted = Object.values(policy.queens).some((queen) => queen.kinds.includes('command') && queen.sandboxes.includes('docker'));
  if (!wanted || policy.general_image === false || dockerProblem(command.docker) !== null) return NOTHING;
  const docker = dockerOf(command);
  const general = generalIn(raw);
  const here = general.map((name) => {
    try {
      return inspect(docker, name);
    } catch {
      return null;
    }
  });
  const has = Math.max(-1, ...here.map((image) => Number(image?.version ?? -1)));
  const file = join(command.folder ?? FOLDER, 'Dockerfile');
  let wants: string | undefined;
  try {
    wants = /^LABEL nectary\.general=(\d{1,9})$/m.exec(readFileSync(file, 'utf8'))?.[1];
  } catch {
    // Said below.
  }
  if (wants === undefined) command.say(`${file} is no general image: it has no label nectary.general with a number`);
  else if (has >= Number(wants)) return NOTHING;
  const behind = wants !== undefined;
  if (has >= 0) return { problem: null, behind };

  const others = policy.images.filter((name) => !name.startsWith(`${NAME}@`));
  // Named there and nowhere to be had: each job that names no image would try to pull it.
  if (general.length > 0) forget(command.policy, general);
  if (others.length > 0) return { problem: null, behind };
  const problem = await getSmall(command, docker);
  if (problem !== null) return { problem: `${problem}, and there is no other image to run a job in`, behind: false };
  const now = readPolicy(command.policy);
  replace(command.policy, `${JSON.stringify({ ...now, images: [SMALL, ...(now.images ?? [])], image_notes: SMALL_NOTES }, null, 2)}\n`);
  return { problem: null, behind };
}

/** Takes images of the worker's own out of the policy as it is by now: what its owner wrote meanwhile stays. */
function forget(path: string, gone: string[]): void {
  const { image_notes: _of, ...now } = readPolicy(path);
  replace(path, `${JSON.stringify({ ...now, images: (now.images ?? []).filter((name) => !gone.includes(name)) }, null, 2)}\n`);
}

/** Why the small image is not here and could not be had, or null. */
async function getSmall({ docker: bin = 'docker', say }: ImageCommand, docker: Docker): Promise<string | null> {
  try {
    docker(['image', 'inspect', SMALL]);
    return null;
  } catch {
    say('getting a small image to begin with, some 55 MB');
  }
  const child = spawn(bin, ['pull', '--quiet', SMALL], { stdio: ['ignore', 'ignore', 'pipe'] });
  let said = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => (said = `${said}${text}`.slice(-2_000)));
  const code = await new Promise<number | string>((done) => {
    child.once('error', (error) => done(error.message));
    child.once('close', (status, signal) => done(status ?? signal ?? 1));
  });
  return code === 0 ? null : `docker could not get ${SMALL} (${said.trim().split('\n').at(-1) || code})`;
}

/** Out of all that a build printed, what it ended with and the line that says why. */
function whyIn(printed: string): string {
  const lines = printed.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const end = lines.pop() ?? 'it said nothing';
  const cause = lines.findLast((line) => /error|unknown|fail|denied|cannot|no space/i.test(line)) ?? lines.at(-1);
  return cause === undefined ? end : `${end}: ${cause.slice(0, 300)}`;
}

/**
 * Builds the general image while the worker works, in a process of its own: docker is waited for with nothing else going
 * on. `at` is told what it is at, and null at the end. One that fails is tried again at the next start.
 */
export function buildBehind(command: ImageCommand, at: (line: string | null) => void): { stop: () => void; done: Promise<void> } {
  const { policy, docker = 'docker', folder, say } = command;
  const program = join(import.meta.dirname, `image${extname(import.meta.filename)}`);
  say('building the general image behind the work: the first time takes some minutes');
  at('building the general image, with compilers, git and python; until it is there, a job that names no image gets the one there is');
  const child = spawn(process.execPath, [program, 'build', `--policy=${policy}`, `--docker=${docker}`, ...(folder === undefined ? [] : [`--folder=${folder}`])], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let said = '';
  let last = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => (said += text));
  child.stderr.setEncoding('utf8').on('data', (text: string) => (last = `${last}${text}`.slice(-4_000)));
  let stopped = false;
  const done = new Promise<void>((end) => {
    const over = (why: string | null): void => {
      at(null);
      if (!stopped) for (const line of why === null ? said.trim().split('\n') : [`could not build the general image: ${why}. It is tried again at the next start; meanwhile a job that names no image runs in the one there is`]) say(line);
      end();
    };
    child.once('error', (error) => over(error.message));
    child.once('close', (code) => over(code === 0 ? null : whyIn(last)));
  });
  return {
    stop: () => {
      stopped = true;
      // With the docker it waits for: alone, that one would go on building for nobody.
      try {
        if (child.pid !== undefined) process.kill(process.platform === 'win32' ? child.pid : -child.pid);
      } catch {
        // It ended by itself.
      }
    },
    done,
  };
}

type RawPolicy = Record<string, unknown> & { images?: string[]; image_notes?: string };

function readPolicy(path: string): RawPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
    parsePolicy(raw);
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return raw as RawPolicy;
}

const generalIn = (policy: RawPolicy): string[] => (policy.images ?? []).filter((image) => image.startsWith(`${NAME}@`));

/** Puts the image first in the policy, then lets go of this worker's earlier ones. In that order: a job that starts meanwhile finds its image. */
function adopt(docker: Docker, image: Image, { policy: path, say }: ImageCommand): void {
  const policy = readPolicy(path);
  const before = generalIn(policy);
  const next: RawPolicy = {
    ...policy,
    images: [image.pinned, ...(policy.images ?? []).filter((name) => !before.includes(name))],
    image_notes: notesFor(docker, image, before[0], policy.image_notes),
  };
  parsePolicy(next);
  if (JSON.stringify(next) !== JSON.stringify(policy)) replace(path, `${JSON.stringify(next, null, 2)}\n`);
  say(`${path}: a job that names no image runs in ${image.pinned} (${next.image_notes})`);

  const tags = docker(['images', NAME, '--format', '{{.Tag}}']).split('\n');
  for (const tag of tags) {
    if (!tag.endsWith(ownEnd(path)) || `${NAME}:${tag}` === ownTag(image, path)) continue;
    try {
      // Not forced: docker keeps one a container still uses.
      docker(['image', 'rm', `${NAME}:${tag}`]);
      say(`removed ${NAME}:${tag}`);
    } catch (error) {
      say(`${NAME}:${tag} stays for now, the next build takes it away: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** The version, always the image's own; then the owner's words if they wrote some, else the image's. */
function notesFor(docker: Docker, image: Image, before: string | undefined, written: string | undefined): string {
  const words = written?.replace(/^general \d+(: |$)/, '') ?? '';
  let own = words !== '' && words !== image.words && written !== SMALL_NOTES;
  if (own && before !== undefined) {
    try {
      own = inspect(docker, before).words !== words;
    } catch {
      // The earlier image is gone, and with it whose words these are: taken for the owner's.
    }
  }
  const said = own ? words : image.words;
  return `general ${image.version}${said === '' ? '' : `: ${said}`}`.slice(0, MAX_IMAGE_NOTES);
}

/** Whole or not at all: a worker may read it at any moment. */
function replace(path: string, text: string): void {
  const real = realpathSync(path);
  const temp = `${real}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, text, { mode: statSync(real).mode & 0o777, flag: 'wx' });
    renameSync(temp, real);
  } finally {
    rmSync(temp, { force: true });
  }
}

const USAGE = 'usage: nectary image build | save <file> | load <file>   [--policy policy.json]';

export function main(argv: string[]): void {
  try {
    const { values, positionals } = parseArgs({ args: argv, strict: true, allowPositionals: true, options: { policy: { type: 'string', default: 'policy.json' }, docker: { type: 'string', default: 'docker' }, folder: { type: 'string' } } });
    const [what, file, ...more] = positionals;
    takeUpPolicy(values.policy);
    const command: ImageCommand = { policy: values.policy, docker: values.docker, ...(values.folder === undefined ? {} : { folder: values.folder }), say: (line) => void process.stdout.write(`${line}\n`) };
    if (what === 'build' && file === undefined) return buildImage(command);
    if (what === 'save' && file !== undefined && more.length === 0) return saveImage(resolve(file), command);
    if (what === 'load' && file !== undefined && more.length === 0) return loadImage(resolve(file), command);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  fail(USAGE);
}

if (isMain(import.meta.url)) main(process.argv.slice(2));
