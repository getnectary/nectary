// The service of a machine that sends work and its clients, over a real socket, with a bridge on the virtual clock.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DirJournal, JobTasks, runCommand, tools, type Bridge } from '../../src/bridge/index.ts';
import { exchange, hello, Queens, QueenClient, QueenService, retire, ticketFor } from '../../src/queen/index.ts';
import { sha256Hex } from '../../src/protocol/index.ts';
import { SeededRandom } from '../../src/testkit/index.ts';
import { workerA, folderOf, queen, SUMMARISE, world } from '../bridge/world.ts';

const dirs: string[] = [];
const running: QueenService[] = [];
afterEach(() => {
  for (const service of running.splice(0)) service.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MAKE = { run: { kind: 'command' as const, argv: ['make'] } };

/** A service over the world's node; `next` puts another in its place, over the same journal, as an update does. */
async function served(options: Parameters<typeof world>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nq-'));
  dirs.push(dir);
  const journal = new DirJournal(join(dir, 'journal'));
  const w = world({ journal, ...options });
  let bridge: Bridge = w.bridge;
  let count = 0;
  const log: string[] = [];
  const serve = async (): Promise<{ service: QueenService; socket: string; queens: Queens; passing: string }> => {
    count += 1;
    const n = count;
    const queens = new Queens({
      open: (at, say) => {
        if (at !== '/p') throw new Error(`no queen in ${at}`);
        say(`opened by ${n}`);
        return { bridge, queen: queen.id, node: 'https://node.example', own: ['/p'] };
      },
      stamp: () => 'same',
      dirs: [],
      remember: () => undefined,
      say: (line) => void log.push(line),
    });
    const passing = join(dir, `passing-${n}`);
    const service = new QueenService({
      queens,
      print: `code ${n}`,
      pid: n,
      passing,
      clock: w.clock,
      random: new SeededRandom(70 + n),
      page: () => ({ url: 'http://127.0.0.1:7077' }),
      ticket: () => 'a ticket',
      leaving: async () => undefined,
    });
    running.push(service);
    const socket = join(dir, `s${n}`);
    await service.listen(socket);
    return { service, socket, queens, passing };
  };
  let now = await serve();
  const said: string[] = [];
  const client = (at = '/p', reach = async () => now.socket) => new QueenClient({ queen: at, reach, random: new SeededRandom(9), say: (line) => void said.push(line) });
  return {
    ...w,
    dir,
    said,
    log,
    now: () => now,
    client,
    next: async () => {
      bridge = w.bridgeOver(journal);
      now = await serve();
      return now;
    },
  };
}

describe('the service of who sends work', () => {
  it('says which code it runs, which queens it holds and where its page is, and gives a ticket for it', async () => {
    const w = await served();
    expect(await hello(w.now().socket)).toMatchObject({ print: 'code 1', pid: 1, page: { url: 'http://127.0.0.1:7077' }, queens: [] });
    expect(await w.client().queen()).toEqual({ id: queen.id, own: ['/p'] });
    expect((await hello(w.now().socket))!.queens).toEqual([{ dir: '/p', id: queen.id, node: 'https://node.example' }]);
    expect(await ticketFor(w.now().socket)).toEqual({ ticket: 'a ticket', page: { url: 'http://127.0.0.1:7077' } });
    expect(await hello(join(w.dir, 'nobody'))).toBeNull();
  });

  it('a client answers as the bridge does: the whole of a job through it, files in and out', async () => {
    const w = await served();
    w.worker(workerA);
    const client = w.client();
    const big = new Uint8Array(3 * 1024 * 1024).map((_, at) => at % 251);
    const { job_id } = await client.start({ run: SUMMARISE, files: [{ path: 'notes.md', bytes: new TextEncoder().encode('some notes') }, { path: 'empty', bytes: new Uint8Array(0) }, { path: 'big.bin', bytes: big }] });
    expect(w.jobOf(job_id).inputs.map((input) => [input.path, input.kind === 'blob' ? input.sha256 : ''])).toEqual([
      ['notes.md', sha256Hex(new TextEncoder().encode('some notes'))],
      ['empty', sha256Hex(new Uint8Array(0))],
      ['big.bin', sha256Hex(big)],
    ]);
    expect(await client.status(job_id)).toEqual(await w.bridge.status(job_id));
    expect((await client.open()).jobs).toEqual((await w.bridge.open()).jobs);

    const waited = client.wait(job_id, 25_000);
    // The call has to be there before the clock moves.
    await expect.poll(async () => (await hello(w.now().socket))!.pid).toBe(1);
    expect(await w.during(waited, 25_000)).toMatchObject({ settled: false, state: 'running' });
    expect((await client.logs(job_id)).tail).toContain('reading notes');
    await w.clock.advanceAsync(60_000);
    expect(await client.wait(job_id, 0)).toMatchObject({ settled: true, state: 'done' });
    expect(await client.result(job_id)).toEqual(await w.bridge.result(job_id));

    const file = await client.getFile(job_id, 'blob.bin');
    expect([...file.bytes]).toEqual([0xff, 0xfe, 0x00]);
    expect((await client.getFile(job_id, 'summary.md', 100)).size).toBe(12);
    await expect(client.getFile(job_id, 'big.txt', 100)).rejects.toMatchObject({ code: 'too_large' });
    const place = join(w.dir, 'big.txt');
    expect(await client.saveFile(job_id, 'big.txt', place)).toMatchObject({ name: 'big.txt', size: 70_000 });
    expect(readFileSync(place, 'utf8')).toBe('x'.repeat(70_000));
    // As with the bridge: a file that is there stays, unless told.
    await expect(client.saveFile(job_id, 'big.txt', place)).rejects.toMatchObject({ code: 'state_conflict' });
    await client.saveFile(job_id, 'big.txt', place, true);
    expect(readdirSync(w.dir).filter((name) => name.endsWith('.part'))).toEqual([]);
    // Nothing of what went by stays with the service.
    expect(readdirSync(w.now().passing)).toEqual([]);

    expect((await client.close(job_id)).state).toBe('closed');
    await expect(client.result(job_id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('the tools and the commands do the same through it, a folder and its executable bits included', async () => {
    const w = await served();
    const client = w.client();
    const tree = join(w.dir, 'tree');
    mkdirSync(join(tree, 'bin'), { recursive: true });
    writeFileSync(join(tree, 'bin', 'go'), '#!/bin/sh\n', { mode: 0o755 });
    const start = tools(client, { cwd: w.dir }).find((tool) => tool.name === 'start')!;
    const started = (await start.call({ ...MAKE, files: [{ from: 'tree' }] })) as { job_id: string; sent: unknown };
    expect(started.sent).toEqual([{ to: 'tree', files: 1, bytes: 10 }]);
    expect(Buffer.from(folderOf(w, started.job_id, 'tree')).includes('#!/bin/sh')).toBe(true);
    let out = '';
    const io = { clock: w.clock, cwd: w.dir, out: (data: string | Uint8Array) => void (out += String(data)), err: () => undefined, read: async () => '' };
    expect(await runCommand(client, ['aside'], {}, null, io)).toBe(0);
    expect(await runCommand(client, ['open'], {}, null, io)).toBe(0);
    expect(out).toContain('no entry of the journal is left aside');
    expect(out).toContain(started.job_id.slice(0, 8));
  });

  it('a task is named by the request id through it too, and not by the one the client makes up for a start without any', async () => {
    const w = await served();
    const client = w.client();
    const tasks = new JobTasks(client, () => ({}));
    const named = await client.start({ ...MAKE, requestId: 'build-docs' });
    expect((await tasks.follow(named.job_id)).taskId).toBe(`build-docs.${named.job_id}`);
    const unnamed = await client.start(MAKE);
    expect((await tasks.follow(unnamed.job_id)).taskId).toBe(unnamed.job_id);
  });

  it('every write sent twice is one: start with its id, stop, send, close', async () => {
    const w = await served();
    w.worker(workerA);
    const client = w.client();
    const first = await client.start({ run: SUMMARISE, requestId: 'mine' });
    expect(await client.start({ run: SUMMARISE, requestId: 'mine' })).toEqual(first);
    await w.clock.advanceAsync(120_000);
    const sent = await client.send(first.job_id, 'and now shorter');
    expect(await client.send(first.job_id, 'and now shorter')).toEqual(sent);
    const other = await client.start(MAKE);
    expect((await client.stop(other.job_id, 'no need')).state).toBe('cancelled');
    expect((await client.stop(other.job_id, 'no need').catch((error: unknown) => error))).toEqual(await w.bridge.stop(other.job_id, 'no need').catch((error: unknown) => error));
    expect((await client.close(other.job_id)).state).toBe('closed');
    expect((await client.close(other.job_id)).state).toBe('closed');
    expect(w.bridge.known()).toHaveLength(1);
  });

  it('what a call is refused comes with its code, and what the bridge said meanwhile is told to whoever called', async () => {
    const w = await served();
    await expect(w.client().status('nothing')).rejects.toMatchObject({ code: 'not_found' });
    expect(w.said).toEqual(['opened by 1']);
    await w.client().workers();
    expect(w.said).toEqual(['opened by 1']);
    expect(w.log).toEqual(['/p: opened by 1']);
    await expect(w.client('/other').status('x')).rejects.toThrow('no queen in /other');
    // What is not a call is refused, and the service goes on.
    const { line } = await exchange(w.now().socket, '/call', { queen: '/p', call: 'format the disk' });
    expect(line).toMatchObject({ error: { code: 'bad_request' } });
    // One that was left running since before it was updated names its queen by another field: it is told so, each time.
    for (let time = 0; time < 2; time += 1) {
      expect((await exchange(w.now().socket, '/call', { project: '/p', call: 'workers' })).line).toMatchObject({ error: { code: 'unsupported_version', message: expect.stringContaining('start it again') } });
    }
    expect((await exchange(w.now().socket, '/elsewhere', {})).line).toMatchObject({ error: { code: 'not_found' } });
    // A first line that is not JSON is refused by its code, not by hanging up as a service that left would.
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: w.now().socket, path: '/call', method: 'POST', agent: false }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on('error', reject);
      req.end('not json\n');
    });
    expect(status).toBe(400);
    expect(await hello(w.now().socket)).not.toBeNull();
  });

  it('a file that is not what it said when it was sent is no job', async () => {
    const w = await served();
    const short = { size: 10, read: () => [new Uint8Array(4)] };
    await expect(w.client().start({ ...MAKE, files: [{ path: 'a', bytes: short }] })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('changed while it was read') });
    const broken = {
      size: 10,
      read: function* (): Generator<Uint8Array> {
        yield new Uint8Array(4);
        throw new Error('the disk went away');
      },
    };
    await expect(w.client().start({ ...MAKE, files: [{ path: 'a', bytes: broken }] })).rejects.toThrow('the disk went away');
    // One that grew is not let run over into the file that comes after it.
    const grown = { size: 4, read: () => [new Uint8Array(8)] };
    await expect(w.client().start({ ...MAKE, files: [{ path: 'a', bytes: grown }, { path: 'b', bytes: new Uint8Array(4) }] })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('a changed while it was read') });
    expect(w.bridge.known()).toEqual([]);
    await expect.poll(() => readdirSync(w.now().passing)).toEqual([]);
  });
});

describe('a service that another takes the place of', () => {
  it('ends once what it has going is answered: a wait is not cut, and the next call goes to the new one', async () => {
    const w = await served();
    const client = w.client();
    const { job_id } = await client.start(MAKE);
    const old = w.now();
    const waited = client.wait(job_id, 20_000);
    await expect.poll(async () => (await hello(old.socket))!.pid).toBe(1);
    await retire(old.socket);
    let gone = false;
    const drained = old.service.drained().then(() => (gone = true));
    expect(await hello(old.socket)).toBeNull();
    await w.next();
    expect((await client.status(job_id)).state).toBe('queued');
    expect(w.said).toEqual(['opened by 1', 'opened by 2']);
    expect(gone).toBe(false);
    expect(await w.during(waited, 20_000)).toMatchObject({ job_id, settled: false });
    await drained;
    expect(existsSync(old.passing)).toBe(false);
    // Asked again when it is gone, it is no fault.
    await retire(old.socket);
  });

  it('a call it left without an answer is made again to the next one, and a start is still one job', async () => {
    const w = await served();
    const first = w.now();
    let tries = 0;
    const client = w.client('/p', async () => {
      tries += 1;
      if (tries === 1) {
        // The answer is lost on the way: the job was made.
        await w.client().start({ ...MAKE, requestId: `once-${Buffer.from(new SeededRandom(9).bytes(16)).toString('hex')}` });
        return join(w.dir, 'nobody');
      }
      return w.now().socket;
    });
    const { job_id } = await client.start(MAKE);
    expect(tries).toBe(2);
    expect(w.bridge.known().map((job) => job.job_id)).toEqual([job_id]);
    first.service.stop();
    const nobody = w.client('/p', async () => first.socket);
    await expect(nobody.status(job_id)).rejects.toMatchObject({ code: 'unavailable', details: { service: 'gone' } });
  });
});

describe('the queens of a service', () => {
  const held = (over: Partial<ConstructorParameters<typeof Queens>[0]> = {}) => {
    const w = world();
    const opened: string[] = [];
    const remembered: string[][] = [];
    let stamp = 'a';
    const queens = new Queens({
      open: (dir) => {
        if (dir === '/broken') throw new Error('no key');
        opened.push(dir);
        return { bridge: w.bridge, queen: queen.id, node: 'https://n', own: [] };
      },
      stamp: () => stamp,
      dirs: ['/broken'],
      remember: (dirs) => void remembered.push(dirs),
      say: () => undefined,
      ...over,
    });
    return { queens, opened, remembered, change: () => (stamp = 'b') };
  };

  it('each is opened once, again when its node or its key changed, and kept for the next service', () => {
    const { queens, opened, remembered, change } = held();
    queens.at('/one');
    queens.at('/one');
    queens.at('/two');
    expect(opened).toEqual(['/one', '/two']);
    change();
    queens.at('/one');
    expect(opened).toEqual(['/one', '/two', '/one']);
    expect(remembered).toEqual([['/broken', '/one'], ['/broken', '/one', '/two']]);
  });

  it('one that does not open is told with why, and costs the others nothing', () => {
    const { queens } = held();
    queens.at('/one');
    expect(queens.all().map((one) => ('error' in one ? one : one.dir))).toEqual([{ dir: '/broken', error: 'no key' }, '/one']);
  });

  it('who joined while only the page looked is told to who gives the work, once', async () => {
    const news = [['linux joined'], [], ['mac joined'], []];
    const w = world();
    const { queens } = held({ open: () => ({ bridge: Object.assign(Object.create(w.bridge) as Bridge, { meet: async () => news.shift() ?? [] }), queen: queen.id, node: 'https://n', own: [] }) });
    const { queen: one } = queens.at('/one');
    await one.takeIn();
    await one.takeIn();
    expect(await one.meet()).toEqual(['linux joined', 'mac joined']);
    expect(await one.meet()).toEqual([]);
  });
});
