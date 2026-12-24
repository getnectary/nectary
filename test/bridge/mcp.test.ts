import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { MCP_VERSIONS, sealInput, serveMcp, type Bridge } from '../../src/bridge/index.ts';
import { MAX_INPUTS, openBlob, packArchive, readArchive, sha256Hex, utf8, type ArchiveEntry } from '../../src/protocol/index.ts';
import { folderOf, donorA, project, SUMMARISE, world } from './world.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-mcp-'));
  dirs.push(dir);
  return dir;
}

interface Reply {
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ToolResult {
  isError: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent: Record<string, unknown>;
}

/** An MCP client over a pair of streams: what the queen's side writes and reads. */
function client(bridge: Bridge, cwd: string, own?: string[], savePaths?: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const served = serveMcp(bridge, { cwd, ...(own === undefined ? {} : { own }), ...(savePaths === undefined ? {} : { savePaths }) }, input, output);
  const lines: Reply[] = [];
  const waiting = new Map<unknown, (reply: Reply) => void>();
  createInterface({ input: output }).on('line', (line) => {
    const reply = JSON.parse(line) as Reply;
    lines.push(reply);
    waiting.get(reply.id)?.(reply);
  });
  let next = 1;
  const rpc = (method: string, params?: unknown): Promise<Reply> => {
    const id = next++;
    const answered = new Promise<Reply>((resolve) => waiting.set(id, resolve));
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
    return answered;
  };
  const notify = (method: string, params?: unknown): void => {
    input.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }) + '\n');
  };
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const reply = await rpc('tools/call', { name, arguments: args });
    if (reply.error !== undefined) throw new Error(`JSON-RPC error ${reply.error.code}: ${reply.error.message}`);
    return reply.result as unknown as ToolResult;
  };
  /** The structured answer of a call that must succeed. */
  const ok = async <T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const result = await call(name, args);
    if (result.isError) throw new Error(`${name} failed: ${result.content[0]?.text}`);
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
    return result.structuredContent as T;
  };
  const end = async (): Promise<void> => {
    input.end();
    await served;
  };
  return { rpc, notify, call, ok, end, lines, input, output };
}

const file = (path: string, text: string): ArchiveEntry => ({ kind: 'file', path, executable: false, bytes: utf8(text) });

function errorOf(result: ToolResult): { code: string; message: string } {
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: { code: string; message: string } }).error;
}

describe('bridge over MCP: the handshake', () => {
  it('answers initialize with the version asked for when it knows it, else its newest, and tools as its one capability', async () => {
    const w = world();
    const c = client(w.bridge, tempDir());
    const known = await c.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    expect(known.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'nectary-bridge' },
    });
    expect(String(known.result!.instructions)).toMatch(/wait/);
    // What a donor gives is looked at first, and a limit of it is a person's to change: said, not gone round in silence.
    expect(String(known.result!.instructions)).toMatch(/Before the first job, call workers.*keeps a script for this work, look for it first and run it as it is.*not as root.*image read-only.*not unpacked by hand.*needs\.setup.*runs the script once.*setup: ask.*say the plan to the person before preparing anything.*do not rehearse it on this machine.*named in its notes for agents.*nectary allow.*--once.*--always.*Tell the person which job waits.*Never try to change a donor yourself, and never reach its machine another way/s);
    const unknown = await c.rpc('initialize', { protocolVersion: '1999-01-01' });
    expect(unknown.result!.protocolVersion).toBe(MCP_VERSIONS[0]);
    await c.end();
  });

  it('answers ping, and never answers a notification, known or not', async () => {
    const w = world();
    const c = client(w.bridge, tempDir());
    c.notify('notifications/initialized');
    c.notify('notifications/cancelled', { requestId: 7 });
    expect((await c.rpc('ping')).result).toEqual({});
    await c.end();
    expect(c.lines).toHaveLength(1);
  });

  it('lists one tool per bridge call, each with a JSON Schema for its input and a description', async () => {
    const w = world();
    const c = client(w.bridge, tempDir());
    const { tools } = (await c.rpc('tools/list')).result as { tools: Array<{ name: string; description: string; inputSchema: { type: string; required?: string[] } }> };
    expect(tools.map((tool) => tool.name)).toEqual(['start', 'status', 'wait', 'logs', 'result', 'get_file', 'send', 'stop', 'close', 'workers']);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.description.length).toBeGreaterThan(20);
    }
    expect(tools.find((tool) => tool.name === 'get_file')!.inputSchema.required).toEqual(['job_id', 'name']);
    await c.end();
  });

  it('a tool it does not have and a method it does not know are JSON-RPC errors; a bad line too', async () => {
    const w = world();
    const c = client(w.bridge, tempDir());
    expect((await c.rpc('tools/call', { name: 'merge', arguments: {} })).error?.code).toBe(-32602);
    expect((await c.rpc('resources/list')).error?.code).toBe(-32601);
    c.input.write('not json\n');
    await c.end();
    expect(c.lines.at(-1)).toMatchObject({ id: null, error: { code: -32700 } });
  });
});

describe('bridge over MCP: what an agent is to work by', () => {
  it('goes under context/ and is named in the job, a file and a folder, and the same start again is the same job', async () => {
    const w = world();
    w.donor(donorA);
    await w.clock.advanceAsync(1_000);
    const cwd = tempDir();
    writeFileSync(join(cwd, 'AGENTS.md'), 'Use Vuetify.\n');
    symlinkSync('AGENTS.md', join(cwd, 'CLAUDE.md'));
    mkdirSync(join(cwd, 'skills', 'cms'), { recursive: true });
    writeFileSync(join(cwd, 'skills', 'cms', 'SKILL.md'), 'steps');
    writeFileSync(join(cwd, 'skills', 'cms', 'draft.md'), 'no');
    const c = client(w.bridge, cwd);
    const args = { run: SUMMARISE, context: [{ from: 'CLAUDE.md' }, { from: 'AGENTS.md', to: 'api/AGENTS.md' }, { from: 'skills/cms/', exclude: ['draft.md'] }], files: [{ from: 'AGENTS.md' }], request_id: 'one' };
    const { job_id, sent } = await c.ok<{ job_id: string; sent: Array<{ to: string }> }>('start', args);
    expect(sent.map(({ to }) => to)).toEqual(['AGENTS.md', 'context/CLAUDE.md', 'context/api/AGENTS.md', 'context/cms']);
    const context = ['context/CLAUDE.md', 'context/api/AGENTS.md', 'context/cms'];
    expect(w.jobOf(job_id).run).toEqual({ ...SUMMARISE, context });
    // What a link points to is sent, not the link.
    expect(w.jobOf(job_id).inputs.find((input) => input.path === 'context/CLAUDE.md')).toMatchObject({ kind: 'blob', sha256: sha256Hex(utf8('Use Vuetify.\n')) });
    expect(readArchive(folderOf(w, job_id, 'context/cms')).map((entry) => entry.path)).toEqual(['SKILL.md']);
    expect(await c.ok('status', { job_id })).toMatchObject({ context });
    expect((await c.ok<{ job_id: string }>('start', args)).job_id).toBe(job_id);
    expect(w.store.listJobs(project.id)).toHaveLength(1);
    await c.end();
  });

  it('an agent job that says nothing of it is refused, and one that says there is none is told so by status', async () => {
    const w = world();
    const c = client(w.bridge, tempDir());
    expect(errorOf(await c.call('start', { run: SUMMARISE }))).toMatchObject({ code: 'bad_request', message: expect.stringMatching(/says its context.*loads no rules and no skills by itself.*\[\] when it needs none/) });
    expect(w.store.listJobs(project.id)).toEqual([]);
    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE, context: [] });
    expect(w.jobOf(job_id).run).toEqual(SUMMARISE);
    expect(await c.ok('status', { job_id })).toMatchObject({ context: [] });
    await c.end();
  });

  it('refuses one that is not there, that leaves its folder, twice the same name, or for a command', async () => {
    const w = world();
    w.donor(donorA);
    await w.clock.advanceAsync(1_000);
    const cwd = tempDir();
    writeFileSync(join(cwd, 'AGENTS.md'), 'x');
    const c = client(w.bridge, cwd);
    const refusal = async (args: Record<string, unknown>) => errorOf(await c.call('start', args));
    expect((await refusal({ run: SUMMARISE, context: [{ from: 'gone.md' }] })).message).toMatch(/cannot read .*gone\.md: ENOENT/);
    expect((await refusal({ run: SUMMARISE, context: [{ from: 'AGENTS.md', to: '../AGENTS.md' }] })).message).toMatch(/not a relative path inside the workspace/);
    expect((await refusal({ run: SUMMARISE, context: [{ from: 'AGENTS.md' }, { from: 'AGENTS.md' }] })).message).toMatch(/duplicate/);
    expect((await refusal({ run: SUMMARISE, context: 'AGENTS.md' })).message).toMatch(/context is a list/);
    expect((await refusal({ run: SUMMARISE, context: ['AGENTS.md'] })).message).toMatch(/each of context needs from/);
    expect((await refusal({ run: { kind: 'command', argv: ['true'] }, context: [{ from: 'AGENTS.md' }] })).message).toMatch(/for an agent job/);
    expect(w.store.listJobs(project.id)).toEqual([]);
    await c.end();
  });
});

describe('bridge over MCP: the tools', () => {
  it('start reads files and folders from this machine into the job, and the same request_id gets the same job', async () => {
    const w = world();
    const cwd = tempDir();
    writeFileSync(join(cwd, 'notes.md'), 'some notes\n');
    mkdirSync(join(cwd, 'src', 'deep'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.txt'), 'a');
    writeFileSync(join(cwd, 'src', 'deep', 'b.txt'), 'b');
    const c = client(w.bridge, cwd);
    const args = {
      run: SUMMARISE,
      context: [],
      files: [{ from: 'notes.md' }, { from: join(cwd, 'src'), to: 'code' }],
      request_id: 'summary-1',
    };
    const { job_id } = await c.ok<{ job_id: string }>('start', args);
    const job = w.jobOf(job_id);
    expect(job.inputs.map((input) => input.path).sort()).toEqual(['code', 'notes.md']);
    const notes = job.inputs.find((input) => input.path === 'notes.md')!;
    expect(notes).toMatchObject({ kind: 'blob', sha256: sha256Hex(utf8('some notes\n')) });
    // The folder is one input, whatever it holds: the node has it sealed, as it has the file.
    const packed = packArchive([file('a.txt', 'a'), { kind: 'folder', path: 'deep' }, file('deep/b.txt', 'b')]);
    expect(job.inputs.find((input) => input.path === 'code')).toEqual({ kind: 'archive', sha256: sha256Hex(packed), size: packed.length, path: 'code' });
    const code = sealInput(project.secrets, packed);
    expect(w.store.getBlob(project.id, code.ref.stored)).toEqual(code.sealed);

    expect(await c.ok('start', args)).toEqual({ job_id, sent: [{ to: 'notes.md', files: 1, bytes: 11 }, { to: 'code', files: 2, bytes: 2 }] });
    expect(w.store.listJobs(project.id)).toHaveLength(1);
    await c.end();
  });

  it('start sends a folder whole: more files than a job has inputs, each with its executable bit, but what exclude names', async () => {
    const w = world();
    const cwd = tempDir();
    const repo = join(cwd, 'repo');
    for (const dir of ['src/gen', '.git/objects', 'node_modules/dep', 'build/tmp', 'build/keep', 'empty']) mkdirSync(join(repo, dir), { recursive: true });
    for (let index = 0; index < MAX_INPUTS + 44; index += 1) writeFileSync(join(repo, 'src', 'gen', `f${index}.txt`), String(index));
    writeFileSync(join(repo, 'gradlew'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(repo, 'README.md'), 'read me', { mode: 0o644 });
    for (const left of ['.git/objects/pack', 'node_modules/dep/index.js', 'build/tmp/x.o', 'src/node_modules']) writeFileSync(join(repo, left), 'left out');
    writeFileSync(join(repo, 'build', 'keep', 'app.bin'), 'kept');
    const c = client(w.bridge, cwd);
    const answer = await c.ok<{ job_id: string }>('start', { run: SUMMARISE, context: [], files: [{ from: 'repo', exclude: ['.git', 'node_modules', 'build/tmp'] }] });
    expect(answer).toEqual({ job_id: answer.job_id, sent: [{ to: 'repo', files: MAX_INPUTS + 44 + 3, bytes: expect.any(Number) }] });
    expect(w.jobOf(answer.job_id).inputs).toHaveLength(1);
    const entries = readArchive(folderOf(w, answer.job_id, 'repo'));
    const paths = entries.map((entry) => entry.path);
    expect(paths.filter((path) => path.startsWith('src/gen/'))).toHaveLength(MAX_INPUTS + 44);
    expect(paths.filter((path) => !path.startsWith('src/gen/'))).toEqual(['README.md', 'build', 'build/keep', 'build/keep/app.bin', 'empty', 'gradlew', 'src', 'src/gen']);
    expect(entries.find((entry) => entry.path === 'gradlew')).toMatchObject({ kind: 'file', executable: true });
    expect(entries.find((entry) => entry.path === 'README.md')).toMatchObject({ kind: 'file', executable: false });
    expect(entries.find((entry) => entry.path === 'empty')).toEqual({ kind: 'folder', path: 'empty' });
    await c.end();
  });

  it('start never sends the bridge\'s own folder nor the project\'s key, wherever they are in a folder, and says so', async () => {
    const w = world();
    const cwd = tempDir();
    const repo = join(cwd, 'repo');
    mkdirSync(join(repo, '.nectary', 'journal'), { recursive: true });
    mkdirSync(join(repo, 'secrets'));
    writeFileSync(join(repo, '.nectary', 'project.key'), 'the seed');
    writeFileSync(join(repo, '.nectary', 'journal', 'state.json'), '{}');
    writeFileSync(join(repo, 'secrets', 'other.key'), 'a key kept elsewhere');
    writeFileSync(join(repo, 'secrets', 'notes.txt'), 'goes');
    writeFileSync(join(repo, 'a.txt'), 'a');
    // Named another way than the disk does: through a link to the folder above.
    symlinkSync(cwd, join(cwd, 'again'));
    const own = [join(cwd, 'again', 'repo', '.nectary'), join(repo, 'secrets', 'other.key')];
    const c = client(w.bridge, cwd, own);
    const answer = await c.ok<{ job_id: string; withheld: unknown; sent: unknown }>('start', { run: SUMMARISE, context: [], files: [{ from: 'repo' }] });
    expect(answer.withheld).toEqual(['repo/.nectary', 'repo/secrets/other.key']);
    expect(answer.sent).toEqual([{ to: 'repo', files: 2, bytes: 5 }]);
    expect(readArchive(folderOf(w, answer.job_id, 'repo')).map((entry) => entry.path)).toEqual(['a.txt', 'secrets', 'secrets/notes.txt']);
    // Without the bridge saying what is its own, all of it would go: the check is this one.
    const open = client(w.bridge, cwd);
    const all = await open.ok<{ job_id: string }>('start', { run: SUMMARISE, context: [], files: [{ from: 'repo' }] });
    expect(readArchive(folderOf(w, all.job_id, 'repo')).map((entry) => entry.path)).toContain('.nectary/project.key');
    await c.end();
    await open.end();
  });

  it('start refuses the bridge\'s own folder, anything in it, and the key, when one is what is passed, also through a link', async () => {
    const w = world();
    const cwd = tempDir();
    mkdirSync(join(cwd, '.nectary', 'journal'), { recursive: true });
    writeFileSync(join(cwd, '.nectary', 'project.key'), 'the seed');
    writeFileSync(join(cwd, 'elsewhere.key'), 'a key kept elsewhere');
    symlinkSync(join(cwd, 'elsewhere.key'), join(cwd, 'innocent.txt'));
    symlinkSync(join(cwd, '.nectary'), join(cwd, 'cache'));
    const c = client(w.bridge, cwd, [join(cwd, '.nectary'), join(cwd, 'elsewhere.key')]);
    for (const from of ['.nectary', '.nectary/journal', '.nectary/project.key', 'elsewhere.key', 'innocent.txt', 'cache']) {
      const refused = await c.call('start', { run: SUMMARISE, context: [], files: [{ from }] });
      expect(refused.isError, from).toBe(true);
      expect(refused.structuredContent, from).toMatchObject({ error: { code: 'bad_request', message: expect.stringContaining('never passed to a job') } });
    }
    expect(w.store.listJobs(project.id)).toHaveLength(0);
    await c.end();
  });

  it('start says how many files and bytes went for each thing passed, and which exclude named nothing that was there', async () => {
    const w = world();
    const cwd = tempDir();
    mkdirSync(join(cwd, 'repo', 'build'), { recursive: true });
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(join(cwd, 'repo', 'a.txt'), 'four');
    writeFileSync(join(cwd, 'repo', 'build', 'x.o'), 'left out');
    writeFileSync(join(cwd, 'repo', 'cert.pem'), 'goes, whatever the pattern meant');
    writeFileSync(join(cwd, 'docs', 'b.txt'), 'sixsix');
    writeFileSync(join(cwd, 'notes.txt'), 'nine nine');
    const c = client(w.bridge, cwd);
    const answer = await c.ok<Record<string, unknown>>('start', {
      run: SUMMARISE,
      context: [],
      files: [{ from: 'repo', exclude: ['build', '*.pem', './build'] }, { from: 'docs', to: 'in/docs', exclude: ['build'] }, { from: 'notes.txt' }],
    });
    expect(answer.sent).toEqual([
      { to: 'repo', files: 2, bytes: 4 + 32 },
      { to: 'in/docs', files: 1, bytes: 6 },
      { to: 'notes.txt', files: 1, bytes: 9 },
    ]);
    // `build` was there in one of the two folders: not said.
    expect(answer.unmatched_exclude).toEqual(['*.pem', './build']);
    expect(answer.skipped).toBeUndefined();
    expect(answer.withheld).toBeUndefined();
    await c.end();
  });

  it('start follows no link out of a folder: it is not sent, and the answer says which', async () => {
    const w = world();
    const cwd = tempDir();
    writeFileSync(join(cwd, 'secret.txt'), 'not for the job');
    mkdirSync(join(cwd, 'outside'));
    writeFileSync(join(cwd, 'outside', 'also.txt'), 'nor this');
    mkdirSync(join(cwd, 'repo'));
    writeFileSync(join(cwd, 'repo', 'a.txt'), 'a');
    symlinkSync(join(cwd, 'secret.txt'), join(cwd, 'repo', 'to-file'));
    symlinkSync(join(cwd, 'outside'), join(cwd, 'repo', 'to-folder'));
    const c = client(w.bridge, cwd);
    const answer = await c.ok<{ job_id: string; skipped: unknown }>('start', { run: SUMMARISE, context: [], files: [{ from: 'repo', to: 'in/repo' }] });
    expect(answer.skipped).toEqual({ count: 2, first: ['in/repo/to-file', 'in/repo/to-folder'].sort() });
    const clear = folderOf(w, answer.job_id, 'in/repo');
    expect(readArchive(clear).map((entry) => entry.path)).toEqual(['a.txt']);
    expect(Buffer.from(clear).includes('not for the job')).toBe(false);
    expect(w.store.listBlobs()).toHaveLength(1);
    await c.end();
  });

  it('start refuses a folder past the size a node takes, and a wrong exclude, saying what to do', async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, 'big'));
    writeFileSync(join(cwd, 'big', 'one.bin'), new Uint8Array(600));
    writeFileSync(join(cwd, 'big', 'two.bin'), new Uint8Array(600));
    const w = world();
    const input = new PassThrough();
    const output = new PassThrough();
    const served = serveMcp(w.bridge, { cwd, maxFolderBytes: 1000 }, input, output);
    const answers: string[] = [];
    createInterface({ input: output }).on('line', (line) => answers.push(line));
    const ask = (id: number, files: unknown) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'start', arguments: { run: SUMMARISE, context: [], files } } }) + '\n');
    ask(1, [{ from: 'big' }]);
    ask(2, [{ from: 'big', exclude: 'two.bin' }]);
    ask(3, [{ from: 'big', exclude: ['two.bin'] }]);
    input.end();
    await served;
    // Answers come as each call ends, not in the order asked.
    const [tooLarge, badExclude, fits] = answers.map((line) => JSON.parse(line) as { id: number; result: ToolResult }).sort((a, b) => a.id - b.id).map((reply) => reply.result);
    expect(errorOf(tooLarge!)).toMatchObject({ code: 'too_large', message: expect.stringMatching(/over 1000 bytes: leave out what the job does not need with exclude/) });
    expect(errorOf(badExclude!)).toMatchObject({ code: 'bad_request', message: expect.stringMatching(/exclude is a list/) });
    expect(fits!.isError).toBe(false);
    expect(w.store.listJobs(project.id)).toHaveLength(1);
  });

  it('runs the loop a queen runs: start, wait, logs, result, get_file as text and to a path, send, close', async () => {
    const w = world();
    w.donor(donorA);
    const cwd = tempDir();
    writeFileSync(join(cwd, 'notes.md'), 'some notes\n');
    const c = client(w.bridge, cwd);
    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE, context: [], files: [{ from: 'notes.md' }] });

    const early = await w.during(c.ok<{ settled: boolean; state: string }>('wait', { job_id, max_s: 10 }), 10_000);
    expect(early.settled).toBe(false);
    await w.clock.advanceAsync(25_000);
    expect(await c.ok('logs', { job_id })).toMatchObject({ job_id, tail: expect.stringContaining('reading notes') });
    let done = { settled: false, state: '' };
    for (let calls = 0; !done.settled && calls < 5; calls += 1) {
      done = await w.during(c.ok<{ settled: boolean; state: string }>('wait', { job_id }), 25_000);
    }
    expect(done).toMatchObject({ settled: true, state: 'done' });

    expect(await c.ok('result', { job_id })).toMatchObject({ status: 'done', message: 'Summary written.', donor: donorA.id });
    expect(await c.ok('get_file', { job_id, name: 'summary.md' })).toMatchObject({ name: 'summary.md', text: 'the summary\n' });
    const saved = await c.ok<{ saved_to: string }>('get_file', { job_id, name: 'blob.bin', save_to: 'out/blob.bin' });
    expect(saved.saved_to).toBe(join(cwd, 'out', 'blob.bin'));
    expect([...readFileSync(saved.saved_to)]).toEqual([0xff, 0xfe, 0x00]);

    expect(await c.ok('send', { job_id, text: 'Add a title.' })).toEqual({ job_id, seq: 1, restarted: false });
    expect(await c.ok('send', { job_id, text: 'Add a title.' })).toEqual({ job_id, seq: 1, restarted: false });
    await w.clock.advanceAsync(120_000);
    expect(await c.ok('result', { job_id })).toMatchObject({ seq: 1, status: 'done' });
    expect(await c.ok('close', { job_id })).toMatchObject({ state: 'closed' });
    await c.end();
  });

  it('wait never holds a call longer than its cap, whatever max_s says', async () => {
    const w = world();
    const c = client(w.bridge, tempDir());
    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE, context: [] });
    const started = w.clock.nowMs();
    const view = await w.during(c.ok<{ settled: boolean; state: string }>('wait', { job_id, max_s: 3600 }), 25_000);
    expect(view).toMatchObject({ settled: false, state: 'queued' });
    expect(w.clock.nowMs() - started).toBe(25_000);
    await c.end();
  });

  it('status, stop and workers answer in plain words', async () => {
    const w = world();
    const c = client(w.bridge, tempDir());
    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE, context: [] });
    expect(await c.ok('status', { job_id })).toMatchObject({ job_id, state: 'queued', summary: expect.any(String) });
    const { workers } = await c.ok<{ workers: Array<{ donor: string; online: boolean; summary: string }> }>('workers');
    expect(workers.map((worker) => worker.online)).toEqual([false, false]);
    expect(workers[0]!.summary).toMatch(/never reached the node/);
    expect(await c.ok('stop', { job_id, reason: 'changed my mind' })).toMatchObject({ state: 'cancelled' });
    await c.end();
  });

  it('a failed call is a tool result with isError, its code and why, never a JSON-RPC error', async () => {
    const w = world();
    w.donor(donorA);
    const cwd = tempDir();
    const c = client(w.bridge, cwd);

    const unknown = await c.call('status', { job_id: 'f'.repeat(32) });
    expect(errorOf(unknown).code).toBe('not_found');
    expect(unknown.content[0]!.text).toMatch(/^not_found: /);
    expect(errorOf(await c.call('status', {})).code).toBe('bad_request');
    expect(errorOf(await c.call('start', { run: SUMMARISE, context: [], files: [{ from: 'missing.md' }] })).message).toMatch(/cannot read .*missing\.md: ENOENT/);
    expect(errorOf(await c.call('start', { run: SUMMARISE, context: [], files: [{ from: cwd, to: '../escape' }] })).code).toBe('bad_request');
    expect(errorOf(await c.call('start', { run: { kind: 'agent', instructions: '' }, context: [] })).code).toBe('bad_request');

    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE, context: [] });
    expect(errorOf(await c.call('result', { job_id })).code).toBe('state_conflict');
    await w.clock.advanceAsync(120_000);
    expect(errorOf(await c.call('get_file', { job_id, name: 'blob.bin' })).message).toMatch(/not text: give save_to/);
    expect(errorOf(await c.call('get_file', { job_id, name: 'big.txt' })).code).toBe('too_large');
    expect(errorOf(await c.call('get_file', { job_id, name: 'nope' })).code).toBe('not_found');
    await c.end();
  });
});

describe('get_file with save_to', () => {
  /** A finished job with `summary.md` and `blob.bin`, and a client in a folder of its own. */
  async function finished(own?: (cwd: string) => string[], savePaths?: string[]) {
    const w = world();
    w.donor(donorA);
    const cwd = tempDir();
    const c = client(w.bridge, cwd, own?.(cwd), savePaths);
    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE, context: [] });
    await w.clock.advanceAsync(120_000);
    return { w, c, cwd, job_id };
  }

  it('keeps a file that is there and says so, and replaces it only when the call says overwrite', async () => {
    const { c, cwd, job_id } = await finished();
    writeFileSync(join(cwd, 'notes.txt'), 'mine');
    const refused = errorOf(await c.call('get_file', { job_id, name: 'summary.md', save_to: 'notes.txt' }));
    expect(refused.code).toBe('state_conflict');
    expect(refused.message).toMatch(/overwrite/);
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('mine');
    expect(readdirSync(cwd)).toEqual(['notes.txt']);
    await c.ok('get_file', { job_id, name: 'summary.md', save_to: 'notes.txt', overwrite: true });
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('the summary\n');
    await c.end();
  });

  it('writes nothing through a link, with overwrite or without', async () => {
    const { c, cwd, job_id } = await finished();
    const outside = tempDir();
    writeFileSync(join(outside, 'rc'), 'export A=1\n');
    symlinkSync(join(outside, 'rc'), join(cwd, 'to-file'));
    symlinkSync(join(outside, 'not-there'), join(cwd, 'to-nothing'));
    for (const save_to of ['to-file', 'to-nothing']) {
      for (const overwrite of [false, true]) {
        expect(errorOf(await c.call('get_file', { job_id, name: 'summary.md', save_to, overwrite })).code).toBe('forbidden');
      }
    }
    expect(readFileSync(join(outside, 'rc'), 'utf8')).toBe('export A=1\n');
    expect(readdirSync(outside)).toEqual(['rc']);
    await c.end();
  });

  it('refuses a path outside the working directory, written plainly, with dots, or reached through a linked folder', async () => {
    const { c, cwd, job_id } = await finished();
    const outside = tempDir();
    symlinkSync(outside, join(cwd, 'linked'));
    symlinkSync(join(outside, 'new'), join(cwd, 'linked-to-none'));
    for (const save_to of [join(outside, 'a'), join(outside, 'deep', 'a'), `../${outside.split('/').at(-1)}/a`, 'linked/a', 'linked/deep/a', 'linked-to-none/a']) {
      const refused = errorOf(await c.call('get_file', { job_id, name: 'summary.md', save_to, overwrite: true }));
      expect(refused.code, save_to).toBe('forbidden');
    }
    expect(readdirSync(outside)).toEqual([]);
    await c.end();
  });

  it('writes under a directory named when the bridge started, and makes the folders on the way', async () => {
    const allowed = tempDir();
    const { c, job_id } = await finished(undefined, [allowed]);
    const save_to = join(allowed, 'got', 'deep', 'summary.md');
    expect(await c.ok('get_file', { job_id, name: 'summary.md', save_to })).toMatchObject({ saved_to: save_to, size: 12 });
    expect(readFileSync(save_to, 'utf8')).toBe('the summary\n');
    await c.end();
  });

  it("never writes inside the bridge's own folder, nor over the project's key", async () => {
    const { c, cwd, job_id } = await finished((dir) => [join(dir, '.nectary'), join(dir, 'keys', 'project.key')]);
    mkdirSync(join(cwd, '.nectary'));
    mkdirSync(join(cwd, 'keys'));
    writeFileSync(join(cwd, 'keys', 'project.key'), 'secret');
    symlinkSync(join(cwd, '.nectary'), join(cwd, 'state'));
    for (const save_to of ['.nectary/bridge.json', '.nectary/journal/x', 'state/bridge.json', 'keys/project.key']) {
      expect(errorOf(await c.call('get_file', { job_id, name: 'summary.md', save_to, overwrite: true })).code, save_to).toBe('forbidden');
    }
    expect(readdirSync(join(cwd, '.nectary'))).toEqual([]);
    expect(readFileSync(join(cwd, 'keys', 'project.key'), 'utf8')).toBe('secret');
    await c.ok('get_file', { job_id, name: 'summary.md', save_to: 'keys/other' });
    await c.end();
  });

  it('a file that took the name while the bytes came is kept: the bridge itself gives the name only if it is free', async () => {
    const { w, c, cwd, job_id } = await finished();
    writeFileSync(join(cwd, 'late.txt'), 'mine');
    await expect(w.bridge.saveFile(job_id, 'summary.md', join(cwd, 'late.txt'))).rejects.toMatchObject({ code: 'state_conflict' });
    expect(readFileSync(join(cwd, 'late.txt'), 'utf8')).toBe('mine');
    expect(readdirSync(cwd)).toEqual(['late.txt']);
    expect(existsSync(join(cwd, 'free.txt'))).toBe(false);
    await w.bridge.saveFile(job_id, 'summary.md', join(cwd, 'free.txt'));
    expect(readFileSync(join(cwd, 'free.txt'), 'utf8')).toBe('the summary\n');
    expect(readdirSync(cwd).sort()).toEqual(['free.txt', 'late.txt']);
    await c.end();
  });
});
