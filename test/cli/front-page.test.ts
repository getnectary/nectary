// The page of a node at its own address, open to all that reach it: what each gets, over real HTTP and by the page itself.

import { afterEach, describe, expect, it } from 'vitest';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { readCode } from '../../src/cli/invitation.ts';
import { callPage } from '../../src/cli/node-page.ts';
import { commandJob, doneResult, newKeyPair, SeededRandom, sealerFor } from '../../src/testkit/index.ts';
import { Browser } from './page-dom.ts';
import { closeAll, HTML, world as anyWorld, type WorldOptions } from './page-world.ts';

const keys = new SeededRandom(4411);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const PASSWORD = 'a good long one';

afterEach(closeAll);

async function world(front: NonNullable<WorldOptions['front']> = { told: 'https://10.0.0.5:7443' }, admitted = { projects: [project.id], donors: [donor.id] }) {
  const w = await anyWorld(admitted, { front });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${w.url}/${path}`, { method: 'POST', headers: { origin: w.url, ...headers }, body: JSON.stringify(body) });
  /** The cookie of a browser that set the password, or went in with it. */
  const cookie = async () => {
    const answer = await (w.door!.isSet ? post('enter', { password: PASSWORD }) : post('first', { code: w.door!.code, password: PASSWORD }));
    return answer.headers.getSetCookie()[0]!.split(';')[0]!;
  };
  return { ...w, post, cookie };
}

describe('whoever is not let in', () => {
  it('sees an empty page and whether there is a password, and nothing of the node, nor changes it', async () => {
    const w = await world();
    const page = await fetch(w.url);
    expect(await page.text()).toBe(HTML);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(await (await fetch(`${w.url}/door`)).json()).toEqual({ door: 'password', set: false, in: false });
    const block = { action: 'block', role: 'donor', key: donor.id };
    for (const headers of [{}, { cookie: '__Host-nectary-test=' }, { cookie: `__Host-nectary-test=${'A'.repeat(43)}` }, { authorization: `Bearer ${'t'.repeat(43)}` }] as Array<Record<string, string>>) {
      expect((await fetch(`${w.url}/state`, { headers })).status).toBe(401);
      expect((await w.post('keys', block, headers)).status).toBe(401);
      expect((await w.post('invitations', { action: 'give', id: 'a'.repeat(64), for_ms: 1 }, headers)).status).toBe(401);
      expect((await w.post('address', { url: 'https://evil.example' }, headers)).status).toBe(401);
    }
    // What only this machine may ask is not here at all.
    for (const path of ['ticket', 'reopen']) expect((await w.post(path, {}, { cookie: await w.cookie() })).status).toBe(404);
    expect(w.listed().donors).toEqual([donor.id]);
  });

  it('has a body cut at what a password takes', async () => {
    const w = await world();
    expect((await w.post('enter', { password: 'x'.repeat(5_000) })).status).toBe(413);
    expect((await w.post('enter', { password: PASSWORD, more: 1 })).status).toBe(400);
  });

  it('the machines go on being answered as ever', async () => {
    const w = await world();
    expect(await new HttpProjectLink({ url: w.url, key: project }).workers()).toEqual([]);
    expect((await fetch(`${w.url}/v1/nothing`)).status).toBe(404);
  });
});

describe('the cookie', () => {
  it('no script reads it, it goes over TLS and to this node alone, and it is no good once its browser leaves', async () => {
    const w = await world();
    const answer = await w.post('first', { code: w.door!.code, password: PASSWORD });
    const [set] = answer.headers.getSetCookie();
    expect(set).toMatch(/^__Host-nectary-test=[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; Secure; SameSite=Strict$/);
    expect(await answer.text()).not.toContain(set!.split(/[=;]/)[1]);
    const cookie = set!.split(';')[0]!;
    expect((await fetch(`${w.url}/state`, { headers: { cookie: `other=1; ${cookie}` } })).status).toBe(200);
    for (let twice = 0; twice < 2; twice += 1) expect((await w.post('leave', {}, { cookie })).headers.getSetCookie()[0]).toContain('Max-Age=0');
    expect((await fetch(`${w.url}/state`, { headers: { cookie } })).status).toBe(401);
  });

  it('is no use to another site that the browser has open, nor does a call count that says no origin', async () => {
    const w = await world();
    const cookie = await w.cookie();
    const block = { action: 'block', role: 'donor', key: donor.id };
    for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }] as Array<Record<string, string>>) {
      expect((await w.post('keys', block, { cookie, ...headers })).status).toBe(403);
      expect((await w.post('enter', { password: PASSWORD }, headers)).status).toBe(403);
    }
    const bare = await fetch(`${w.url}/keys`, { method: 'POST', headers: { cookie }, body: JSON.stringify(block) });
    expect(bare.status).toBe(403);
    expect((await fetch(`${w.url}/state`, { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect(w.listed().donors).toEqual([donor.id]);
    // By an address the node was told, whatever stands in front made of the host.
    expect((await w.post('address', { url: 'https://node.example' }, { cookie })).status).toBe(200);
    expect((await w.post('keys', block, { cookie, origin: 'https://node.example' })).status).toBe(200);
  });
});

describe('what is asked of the node through it', () => {
  it('each change twice is one change', async () => {
    const w = await world({ told: null });
    const cookie = await w.cookie();
    const twice = async (path: string, body: unknown) => {
      const answers = [];
      for (let n = 0; n < 2; n += 1) answers.push(((await (await w.post(path, body, { cookie })).json()) as { changed: boolean }).changed);
      return answers;
    };
    // With no address there is nothing to write in the code.
    expect((await w.post('invitations', { action: 'give', id: 'a'.repeat(64), for_ms: 1_000 }, { cookie })).status).toBe(409);
    expect(await twice('address', { url: 'https://192.168.1.5:7443' })).toEqual([true, false]);
    expect(await twice('invitations', { action: 'give', id: 'a'.repeat(64), for_ms: 1_000 })).toEqual([true, false]);
    expect(await twice('invitations', { action: 'take_back', id: 'a'.repeat(64) })).toEqual([true, false]);
    expect(await twice('keys', { action: 'block', role: 'donor', key: donor.id })).toEqual([true, false]);
  });

  it('an address that is not one for other machines is refused, and the first visit that brings it is not left half done', async () => {
    const w = await world({ told: null });
    for (const url of ['http://192.168.1.5:7443', 'https://0.0.0.0:7443', 'https://a:b@node.example', 'https://node.example/path', 'https://node.example/?x', '192.168.1.5', "https://a'b;echo", 'https://$(id)', 'https://a`id`']) {
      expect((await w.post('first', { code: w.door!.code, password: PASSWORD, address: url })).status, url).toBe(400);
    }
    expect(w.door!.isSet).toBe(false);
    const { code } = w.door!;
    for (let twice = 0; twice < 2; twice += 1) expect((await w.post('first', { code, password: PASSWORD, address: 'https://192.168.1.5:7443' })).status).toBe(200);
    expect((await w.state()).url).toBe('https://192.168.1.5:7443');
  });

  it('a node whose address was given when it started takes the first visit all the same, and keeps its address', async () => {
    const w = await world({ told: 'https://node.example', fixed: 'its address was given with --public-url, and stays' });
    const first = await w.post('first', { code: w.door!.code, password: PASSWORD, address: 'https://192.168.1.5:7443' });
    expect(first.status).toBe(200);
    expect(first.headers.getSetCookie()).toHaveLength(1);
    expect((await w.state()).url).toBe('https://node.example');
    // Said from the page afterwards, it is still refused.
    expect((await w.post('address', { url: 'https://192.168.1.5:7443' }, { cookie: await w.cookie() })).status).toBe(403);
  });

  it('hands anybody the files it was given to hand out, and only by their name', async () => {
    const w = await world({ told: null, files: (path) => (path === '/install' ? { type: 'text/x-shellscript', body: 'echo hello' } : undefined) });
    const got = await fetch(`${w.url}/install`);
    expect([got.status, await got.text()]).toEqual([200, 'echo hello']);
    for (const path of ['install/', 'install/../state', 'constructor', '__proto__']) expect((await fetch(`${w.url}/${path}`)).status, path).not.toBe(200);
  });
});

describe('the page, in a browser', () => {
  it('asks for the code and a password, then for the password alone, and lets the machine it makes a line for in', async () => {
    const w = await world({ told: null, install: 'curl -sSf https://node.example/install | sh -s --' }, { projects: [], donors: [] });
    const browser = new Browser();
    const page = await w.visit(browser);
    expect([page.at('first').hidden, page.at('enter').hidden, page.at('content').hidden]).toEqual([false, true, true]);
    page.at('first-address').value = '192.168.1.5:7443';
    page.at('first-code').value = 'wrong';
    page.at('first-password').value = PASSWORD;
    await page.at('first-form').fire('submit');
    expect(page.at('notice').textContent).toContain('not the code');
    page.at('first-code').value = w.door!.code!;
    await page.at('first-form').fire('submit');
    expect([page.at('first').hidden, page.at('content').hidden, page.at('notice').hidden]).toEqual([true, false, true]);
    expect(page.at('title').textContent).toBe('https://192.168.1.5:7443');

    await page.at('add-sender').fire('click');
    page.at('invite-name').value = 'laptop';
    await page.at('invite').fire('submit');
    const line = page.at('made').all().find((one) => one.tag === 'code')!.textContent;
    expect(line).toMatch(/^curl -sSf https:\/\/node\.example\/install \| sh -s -- nectary1\.\S+$/);
    expect(readCode(line.split(' ').at(-1)!)).toEqual({ node: 'https://192.168.1.5:7443', token: expect.any(String) });

    // The same browser opened again is in; another is asked for the password, and one that leaves too.
    expect((await w.visit(browser)).at('content').hidden).toBe(false);
    const other = await w.visit();
    expect([other.at('first').hidden, other.at('enter').hidden]).toEqual([true, false]);
    other.at('enter-password').value = 'not that one';
    await other.at('enter-form').fire('submit');
    expect(other.at('notice').textContent).toContain('not the password');
    other.at('enter-password').value = PASSWORD;
    await other.at('enter-form').fire('submit');
    expect(other.at('content').hidden).toBe(false);
    await page.at('leave').fire('click');
    expect([page.at('enter').hidden, page.at('content').hidden]).toEqual([false, true]);

    // Taken away on the machine of the node: whoever was in is out, and is asked for the new code.
    await callPage(w.access, '/reopen', {});
    await other.refresh();
    expect([other.at('first').hidden, other.at('content').hidden]).toEqual([false, true]);
  });

  it('goes in by the address that the machine of the node prints, once', async () => {
    const w = await world();
    const { ticket } = (await callPage(w.access, '/ticket', {})) as { ticket: string };
    expect((await w.visit(new Browser(), `#${ticket}`)).at('content').hidden).toBe(false);
    const late = await w.visit(new Browser(), `#${ticket}`);
    expect(late.at('content').hidden).toBe(true);
    expect(late.at('notice').textContent).toContain('good once');
  });

  it('with no address for other machines asks for one, and shows the jobs that ended with how, and not what they said', async () => {
    const w = await world({ told: 'https://127.0.0.1:7443' });
    const sealed = sealerFor(donor);
    const job = w.node.jobs.submit(sealed('job', { ...commandJob(project, keys), inputs: [] }, project));
    const link = w.donor(donor);
    const { lease } = await link.claim('a1', { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: { cpu: 8, memory_mb: 16_384 }, projects: [project.id], free_slots: 1 });
    await link.result(lease!.lease_id, sealed('result', { ...doneResult(donor, job), files: [], message: 'what it said' } as never, donor));
    const page = await w.visit(new Browser(), `#${w.door!.ticket()}`);
    expect(page.at('where').hidden).toBe(false);
    expect(page.at('where-why').textContent).toContain('Only this machine reaches https://127.0.0.1:7443');
    expect(page.at('jobs').textContent).toContain('done');
    expect(page.at('jobs').textContent).toContain(job.job_id.slice(0, 8));
    expect(JSON.stringify(await w.state())).not.toContain('what it said');
    page.at('where-address').value = 'https://192.168.1.5:7443/';
    await page.at('where-form').fire('submit');
    expect(page.at('where').hidden).toBe(true);
  });
});
