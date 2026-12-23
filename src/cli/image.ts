// `node src/cli/image.ts build [--policy policy.json]`   builds the general image and puts it first in the policy
// `node src/cli/image.ts save <file> [--policy ...]`     writes the policy's general image to a file
// `node src/cli/image.ts load <file> [--policy ...]`     takes one from such a file, and puts it first in the policy
// The general image is what a command job runs in when it names none: images/general/Dockerfile. It is
// built on each donor and published nowhere. The donor does `build` by itself when it starts, if the image
// is missing or the Dockerfile is newer (`prepareImage`). A running donor takes an edited policy up by itself.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dockerProblem, parsePolicy, type Policy } from '../donor/index.ts';
import { MAX_IMAGE_NOTES } from '../node/index.ts';
import { fail, isMain } from './common.ts';

const NAME = 'nectary-general';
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
 * How the tags of one donor end, known by its policy. A machine may have several donors, and docker keeps an
 * image while a tag names it: each donor has a tag of its own on the image it uses, and takes away no other's.
 */
const ownEnd = (policy: string): string => `-${createHash('sha256').update(realpathSync(policy)).digest('hex').slice(0, 8)}`;
const ownTag = (image: Image, policy: string): string => `${NAME}:${image.version}-${short(image)}${ownEnd(policy)}`;

/** Gives the image under `from`, a tag of the moment, this donor's own tag in its place. */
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
  // The file goes to other donors: it carries a tag that is nobody's.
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
 * What a donor does before it takes work: builds the general image if a job may need it and this machine
 * does not have it, or has an older one than the Dockerfile. Null: nothing is in the way. Else why there
 * is no image to run a job in; with another image in the policy, a failed build is only said.
 */
export function prepareImage(command: ImageCommand): string | null {
  let raw: RawPolicy;
  let policy: Policy;
  try {
    raw = readPolicy(command.policy);
    policy = parsePolicy(raw);
  } catch {
    // Whoever reads the policy next says what is wrong with it.
    return null;
  }
  const wanted = Object.values(policy.projects).some((project) => project.kinds.includes('command') && project.sandboxes.includes('docker'));
  if (!wanted || policy.general_image === false || dockerProblem(command.docker) !== null) return null;
  const docker = dockerOf(command);
  const here = generalIn(raw).map((name) => {
    try {
      return inspect(docker, name);
    } catch {
      return null;
    }
  });
  const has = Math.max(-1, ...here.map((image) => Number(image?.version ?? -1)));
  try {
    const file = `${command.folder ?? FOLDER}/Dockerfile`;
    const wants = /^LABEL nectary\.general=(\d{1,9})$/m.exec(readFileSync(file, 'utf8'))?.[1];
    if (wants === undefined) throw new Error(`${file} has no label nectary.general with a number`);
    if (has >= Number(wants)) return null;
    command.say(`building the general image, version ${wants}: ${has < 0 ? 'this machine does not have it' : `this machine has version ${has}`}. The first time takes some minutes`);
    buildImage(command);
    return null;
  } catch (error) {
    const why = `could not build the general image: ${error instanceof Error ? error.message : String(error)}`;
    const others = policy.images.filter((name) => !name.startsWith(`${NAME}@`));
    if (has < 0 && others.length === 0) return why;
    if (has < 0 && here.length > 0) {
      // Named there and nowhere to be had: each job that names no image would try to pull it.
      // Read again: the build took minutes, and what the owner wrote in the policy meanwhile must stay.
      try {
        const { image_notes: _gone, ...now } = readPolicy(command.policy);
        const gone = new Set(generalIn(raw));
        replace(command.policy, `${JSON.stringify({ ...now, images: (now.images ?? []).filter((name) => !gone.has(name)) }, null, 2)}\n`);
      } catch {
        // No longer a policy: whoever reads it next says what is wrong with it.
      }
    }
    command.say(`${why}. A job that names no image runs in ${has < 0 ? others[0] : policy.images[0]}`);
    return null;
  }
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

/** Puts the image first in the policy, then lets go of this donor's earlier ones. In that order: a job that starts meanwhile finds its image. */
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
  let own = words !== '' && words !== image.words;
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

/** Whole or not at all: a donor may read it at any moment. */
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

const USAGE = 'usage: node src/cli/image.ts build | save <file> | load <file>   [--policy policy.json]';

export function main(argv: string[]): void {
  try {
    const { values, positionals } = parseArgs({ args: argv, strict: true, allowPositionals: true, options: { policy: { type: 'string', default: 'policy.json' }, docker: { type: 'string', default: 'docker' } } });
    const [what, file, ...more] = positionals;
    const command: ImageCommand = { policy: values.policy, docker: values.docker, say: (line) => void process.stdout.write(`${line}\n`) };
    if (what === 'build' && file === undefined) return buildImage(command);
    if (what === 'save' && file !== undefined && more.length === 0) return saveImage(resolve(file), command);
    if (what === 'load' && file !== undefined && more.length === 0) return loadImage(resolve(file), command);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  fail(USAGE);
}

if (isMain(import.meta.url)) main(process.argv.slice(2));
