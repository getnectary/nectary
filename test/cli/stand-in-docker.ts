// A stand-in `docker` that keeps its images in a file, as the real one does with the containerd store: a
// digest is there while a tag names it, and an image in use is not removed.

import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STAND_IN = `
const fs = require('fs');
const at = __dirname + '/state.json';
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(at, 'utf8'));
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
const save = () => fs.writeFileSync(at, JSON.stringify(state));
const die = (text) => { console.error(text); process.exit(1); };
const flag = (name) => args[args.indexOf(name) + 1];
const digestOf = (name) => name.includes('@') ? name.split('@')[1] : state.tags[name];
const drop = () => { for (const digest of Object.keys(state.images)) if (!Object.values(state.tags).includes(digest)) delete state.images[digest]; };
const [one, two] = args;
if (one === 'build') {
  const text = fs.readFileSync(args.at(-1) + '/Dockerfile', 'utf8');
  if (text.includes('RUN false')) die('RUN false: exit code 1');
  const digest = 'sha256:' + require('crypto').createHash('sha256').update(text).digest('hex');
  const labels = Object.fromEntries([...text.matchAll(/^LABEL ([a-z.]+)="?([^"\\n]*)"?$/gm)].map((found) => [found[1], found[2]]));
  state.images[digest] = { labels, arch: state.arch };
  state.tags[flag('--tag')] = digest;
  drop();
} else if (one === 'image' && two === 'inspect') {
  const digest = digestOf(args[2]);
  const image = state.images[digest];
  if (image === undefined) die('No such image: ' + args[2]);
  console.log(JSON.stringify([{ RepoDigests: state.digests ? ['nectary-general@' + digest] : [], Architecture: image.arch, Config: { Labels: image.labels } }]));
} else if (one === 'tag') {
  state.tags[args[2]] = digestOf(args[1]);
  drop();
} else if (one === 'image' && two === 'rm') {
  const digest = state.tags[args[2]];
  if (digest === undefined) die('No such image: ' + args[2]);
  if (state.used.includes(digest) && Object.values(state.tags).filter((other) => other === digest).length === 1) die('conflict: container is using it');
  delete state.tags[args[2]];
  drop();
} else if (one === 'pull') {
  const name = args.at(-1);
  if (state.offline) die('no route to host');
  state.images[digestOf(name)] = { labels: {}, arch: state.arch };
  state.tags[name] = digestOf(name);
} else if (one === 'images') {
  for (const [tag, digest] of Object.entries(state.tags)) if (tag.startsWith(two + ':')) console.log(flag('--format').replace('{{.Tag}}', tag.slice(two.length + 1)).replace('{{.Digest}}', digest));
} else if (one === 'save') {
  const digest = state.tags[args[3]];
  fs.writeFileSync(flag('--output'), JSON.stringify({ tag: args[3], digest, image: state.images[digest] }));
} else if (one === 'load') {
  const file = JSON.parse(fs.readFileSync(flag('--input'), 'utf8'));
  state.images[file.digest] = file.image;
  state.tags[file.tag] = file.digest;
  console.log('Loaded image: ' + file.tag);
} else if (one === 'version') console.log(args.at(-1).includes('Os') ? '29.0.0 linux' : state.arch);
else die('not expected: ' + args.join(' '));
save();
`;

export interface State {
  images: Record<string, unknown>;
  tags: Record<string, string>;
  used: string[];
  digests: boolean;
  arch: string;
  /** It cannot get any image. */
  offline?: boolean;
}

/** Puts a `docker` in the folder, with nothing in it: for a PATH, or to be named by itself. */
export function standInDocker(dir: string): { docker: string; state: string } {
  const at = { docker: join(dir, 'docker'), state: join(dir, 'state.json') };
  writeFileSync(at.docker, `#!${process.execPath}\n${STAND_IN}`);
  chmodSync(at.docker, 0o755);
  writeFileSync(at.state, JSON.stringify({ images: {}, tags: {}, used: [], digests: true, arch: 'arm64' } satisfies State));
  return at;
}
