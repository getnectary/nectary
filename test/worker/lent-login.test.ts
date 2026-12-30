// A login lent to a run, and what is taken back of the folder where a job could write.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAdapter, LentLogin, SecretGuard, type LoginFile } from '../../src/worker/index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function world(text = login('old')): { file: LoginFile; folder: string; copy: string; own: () => string } {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-lent-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'codex'));
  writeFileSync(join(dir, 'codex', 'auth.json'), text, { mode: 0o600 });
  const contained = new CodexAdapter({ home: dir, env: { CODEX_HOME: join(dir, 'codex') } }).contained();
  if (typeof contained === 'string' || !('secrets' in contained) || contained.file === undefined) throw new Error('not a login in a file');
  const folder = join(dir, 'job', 'login');
  return { file: contained.file, folder, copy: join(folder, 'auth.json'), own: () => readFileSync(join(dir, 'codex', 'auth.json'), 'utf8') };
}

const HEAD = Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url');
function login(which: string, account = 'account-1'): string {
  const token = (name: string): string => `${HEAD}.${Buffer.from(`{"aud":["${name}"]}`).toString('base64url')}.signature-of-the-${name}-token-${which}-0123456789`;
  return JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: token('id'), access_token: token('access'), refresh_token: `rt.1.refresh-${which}-abcdefghijklmnopqrstuvwxyz-${which}`, account_id: account }, last_refresh: '2026-12-30T10:00:00Z' });
}

describe('a login lent to a run', () => {
  it('is a copy only its owner reads, and nothing is left of it when the run is over', () => {
    const w = world();
    const lent = new LentLogin(w.file, w.folder);
    expect(readFileSync(w.copy, 'utf8')).toBe(login('old'));
    expect(statSync(w.copy).mode & 0o077).toBe(0);
    expect(lent.takeBack()).toEqual([]);
    expect(existsSync(w.copy)).toBe(false);
    expect(w.own()).toBe(login('old'));
  });

  it('comes back when the CLI renewed it, for the next run, and what is new in it is a secret too', () => {
    const w = world();
    const lent = new LentLogin(w.file, w.folder);
    writeFileSync(w.copy, login('new'));
    const added = lent.takeBack();
    expect(added).toEqual(w.file.secrets(login('new')));
    expect(w.own()).toBe(login('new'));
    expect(statSync(w.file.path).mode & 0o077).toBe(0);
    new LentLogin(w.file, w.folder);
    expect(readFileSync(w.copy, 'utf8')).toBe(login('new'));
  });

  it('that its owner made anew meanwhile stays, though the run renewed the one before', () => {
    const w = world();
    const lent = new LentLogin(w.file, w.folder);
    writeFileSync(w.file.path, login('made-by-hand'));
    writeFileSync(w.copy, login('new'));
    expect(lent.takeBack()).toEqual(w.file.secrets(login('new')));
    expect(w.own()).toBe(login('made-by-hand'));
  });

  it('is not changed for what a job left in its place: another account, half a login, no login, a link, a pipe, a folder', () => {
    const leave: Array<(copy: string, dir: string) => void> = [
      (copy) => writeFileSync(copy, login('new', 'account-2')),
      (copy) => writeFileSync(copy, JSON.stringify({ tokens: { ...JSON.parse(login('new')).tokens, refresh_token: '' } })),
      (copy) => writeFileSync(copy, 'null'),
      (copy) => writeFileSync(copy, '{"tokens":'),
      (copy) => writeFileSync(copy, `${login('new')}${' '.repeat(1024 * 1024)}`),
      (copy) => rmSync(copy),
      (copy, dir) => (rmSync(copy), writeFileSync(join(dir, 'mine'), login('new')), symlinkSync(join(dir, 'mine'), copy)),
      (copy) => (rmSync(copy), spawnSync('mkfifo', [copy])),
      (copy) => (rmSync(copy), mkdirSync(copy), writeFileSync(join(copy, 'x'), 'x')),
    ];
    for (const change of leave) {
      const w = world();
      const lent = new LentLogin(w.file, w.folder);
      change(w.copy, join(w.folder, '..'));
      expect(lent.takeBack(), String(change)).toEqual([]);
      expect(w.own(), String(change)).toBe(login('old'));
      expect(existsSync(w.copy), String(change)).toBe(false);
    }
  });

  it('is written over no file that a link left by an earlier turn leads to', () => {
    const w = world();
    mkdirSync(w.folder, { recursive: true });
    const other = join(w.folder, '..', 'of-the-worker');
    writeFileSync(other, 'mine');
    symlinkSync(other, w.copy);
    new LentLogin(w.file, w.folder);
    expect(readFileSync(other, 'utf8')).toBe('mine');
    expect(lstatSync(w.copy).isFile()).toBe(true);
  });

  it('is known by what is its own, not by how every token begins: work with tokens of another in it is no leak', () => {
    const w = world();
    const guard = new SecretGuard(w.file.secrets(login('old')));
    const { access_token, refresh_token } = JSON.parse(login('old')).tokens as Record<string, string>;
    expect(guard.isIn(`token: ${access_token}`)).toBe(true);
    expect(guard.isIn(`token: ${refresh_token}`)).toBe(true);
    expect(guard.isIn(`a test of ours: ${HEAD}.${Buffer.from('{"aud":["access"]}').toString('base64url')}.of-a-test`)).toBe(false);
  });
});
