// The way of somebody who has just heard of Nectary, from nothing to a job that is done: real processes, the lines as
// the pages give them, a real shell and a real curl. Nothing is read from a file nor written in one by hand.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pageHtml } from '../../src/cli/pages.ts';
import { cleanUp, env, folder, up } from './homes.ts';
import { Browser, openPage, pastTheWarning } from './page-dom.ts';

afterEach(cleanUp);

const PASSWORD = 'a good long one';

/** A machine with a user of its own, where nothing of Nectary has ever been. */
function machine() {
  const home = folder();
  const kept = join(home, '.nectary');
  const { NECTARY_HOME: _, ...clean } = env(kept);
  // Its false Claude Code and docker are what a machine has; the rest of that folder is made by the installer.
  const bin = join(home, 'tools');
  spawnSync('mv', [join(kept, 'bin'), bin]);
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  const PATH = [join(home, '.local', 'bin'), bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':');
  /** What is pasted in its terminal. */
  const paste = (line: string) => {
    const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', line], { cwd: home, env: { ...clean, HOME: home, PATH }, encoding: 'utf8', timeout: 40_000, input: '' });
    return { code: status, out: stdout, err: stderr };
  };
  return { home, kept, paste };
}

describe('from nothing to a job that is done', () => {
  it('a node, its password, a machine that sends by its line, one that lends itself, and the job on both pages', { timeout: 90_000 }, async () => {
    const house = folder();
    const node = await up(house, ['node', '--listen', '127.0.0.1:0', '--own-certificate', '--plain'], /nobody sends work/);
    const address = /https:\/\/127\.0\.0\.1:\d+/.exec(node.said())![0];

    // The first visit: the code that the node printed, a password, and the address other machines are to use.
    const html = pageHtml('node-page.html');
    const browser = new Browser(pastTheWarning);
    const page = await openPage(html, `${address}/`, browser);
    expect(page.at('first').hidden).toBe(false);
    page.at('first-code').value = /sets the password: (\S+)/.exec(node.said())![1]!;
    page.at('first-password').value = PASSWORD;
    page.at('first-address').value = address;
    await page.at('first-form').fire('submit');
    expect(page.at('notice').textContent).toBe('');
    expect(page.at('content').hidden).toBe(false);

    await page.at('add-sender').fire('click');
    page.at('invite-name').value = 'laptop';
    await page.at('invite').fire('submit');
    const line = page.at('made').all().find((one) => one.tag === 'code')!.textContent;
    const laptop = machine();
    const joined = laptop.paste(line);
    expect(joined.code, joined.err).toBe(0);
    expect(statSync(join(laptop.kept, 'app')).mode & 0o077).toBe(0);
    expect(readlinkSync(join(laptop.home, '.local', 'bin', 'nectary'))).toBe(join(laptop.kept, 'bin', 'nectary'));
    // Claude Code there has the tools, by the command that finds its own Node.
    expect(readFileSync(join(laptop.kept, 'claude.txt'), 'utf8')).toContain(`${laptop.kept}/bin/nectary bridge`);
    await page.refresh();
    expect(page.at('made').textContent).toContain('laptop is in');
    expect(page.at('projects').textContent).toContain('laptop');

    // Pasted once more, as whoever did not see it end would: nothing is fetched or made again.
    const before = statSync(join(laptop.kept, 'app')).ino;
    const again = laptop.paste(line);
    expect(again.code, again.err).toBe(0);
    expect(statSync(join(laptop.kept, 'app')).ino).toBe(before);

    // The page that opened there gives the line of a machine to do the work, which has no Docker here.
    const opened = laptop.paste('nectary queen');
    const mine = await openPage(pageHtml('queen-page.html'), opened.out.trim().split('\n').at(-1)!);
    expect(mine.at('lender').hidden).toBe(false);
    mine.at('lend-name').value = 'linux';
    mine.at('may-host').checked = true;
    await mine.at('lend').fire('submit');
    expect(mine.at('notice').textContent).toBe('');
    const lends = mine.at('made').all().find((one) => one.tag === 'code')!.textContent;
    expect(lends).toMatch(/^curl .* --host$/);
    const linux = machine();
    const lent = linux.paste(lends);
    expect(lent.code, lent.err).toBe(0);
    expect(lent.out).toContain('this machine lends itself from now on');
    await mine.refresh();
    expect(mine.at('made').textContent).toContain('linux is in');
    await expect.poll(async () => (await mine.refresh(), mine.at('donors').textContent), { timeout: 15_000 }).toContain('linux✓ ready');

    const started = laptop.paste('nectary jobs start -- sh -c "echo hello from there"');
    expect(started.code, started.err).toBe(0);
    const id = started.out.trim();
    const waited = laptop.paste(`nectary jobs wait ${id} --max-s 30`);
    expect(waited.code, waited.err).toBe(0);

    // On the page of the node that it is done and who asked for it; what it said, on that of the machine that sent it.
    await page.refresh();
    expect(page.at('jobs').textContent).toContain(id.slice(0, 8));
    expect(page.at('jobs').textContent).toContain('done');
    expect(page.at('donors').textContent).toContain('linux');
    expect(await (await browser.fetch(`${address}/state`)).text()).not.toContain('hello from there');
    await mine.refresh();
    expect(mine.at('list').textContent).toContain('done');
    expect(laptop.paste(`nectary jobs result ${id}`).out).toContain('hello from there');
    // And on the machine that did it, whose owner sees what was run on what is theirs.
    const shown = linux.paste('nectary donor page');
    const theirs = await openPage(pageHtml('donor-page.html'), shown.out.trim().split('\n').at(-1)!);
    expect(theirs.at('works').textContent).toContain('laptop');
    expect(theirs.at('lately').textContent).toContain(id.slice(0, 8));
    expect([laptop.paste('nectary queen stop').code, linux.paste('nectary donor stop').code]).toEqual([0, 0]);
  });

  it('a line cut short, or a program that is not the one the node said, installs nothing', { timeout: 60_000 }, async () => {
    const house = folder();
    const node = await up(house, ['node', '--listen', '127.0.0.1:0', '--own-certificate', '--public-url', 'https://127.0.0.1:1', '--plain'], /nobody sends work/);
    const at = /listening on (https:\/\/127\.0\.0\.1:\d+)/.exec(node.said())![1]!;
    const script = await (await pastTheWarning(`${at}/install`, {})).text();
    const laptop = machine();
    writeFileSync(join(laptop.home, 'whole.sh'), script.replaceAll('https://127.0.0.1:1', at));
    writeFileSync(join(laptop.home, 'half.sh'), script.slice(0, script.lastIndexOf('main "$@"')));
    writeFileSync(join(laptop.home, 'other.sh'), script.replaceAll('https://127.0.0.1:1', at).replace(/^PACKAGE=.*$/m, `PACKAGE='${'0'.repeat(64)}'`));
    expect(laptop.paste('sh whole.sh')).toMatchObject({ code: 1, err: expect.stringContaining('the line is not whole') });
    expect(laptop.paste('sh half.sh nectary1.x')).toMatchObject({ code: 0, out: '' });
    expect(existsSync(join(laptop.kept, 'app'))).toBe(false);
    expect(laptop.paste('sh other.sh nectary1.x')).toMatchObject({ code: 1, err: expect.stringContaining('did not arrive whole') });
    expect([existsSync(join(laptop.kept, 'app')), existsSync(join(laptop.kept, 'bin', 'nectary'))]).toEqual([false, false]);
    // Whoever is in between with a certificate of its own is not the node: curl does not take one byte.
    const wrong = laptop.paste(`curl -sSfk --pinnedpubkey 'sha256//${Buffer.alloc(32).toString('base64')}' ${at}/install`);
    expect(wrong).toMatchObject({ code: 90, out: '' });
  });
});
