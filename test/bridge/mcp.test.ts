import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { MCP_VERSIONS, sealInput, serveMcp, type Bridge } from '../../src/bridge/index.ts';
import { sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { donorA, project, SUMMARISE, world } from './world.ts';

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
function client(bridge: Bridge, cwd: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const served = serveMcp(bridge, { cwd }, input, output);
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
      files: [{ from: 'notes.md' }, { from: join(cwd, 'src'), to: 'code' }],
      request_id: 'summary-1',
    };
    const { job_id } = await c.ok<{ job_id: string }>('start', args);
    const job = w.jobOf(job_id);
    expect(job.inputs.map((input) => input.path).sort()).toEqual(['code/a.txt', 'code/deep/b.txt', 'notes.md']);
    const notes = job.inputs.find((input) => input.path === 'notes.md')!;
    expect(notes).toMatchObject({ kind: 'blob', sha256: sha256Hex(utf8('some notes\n')) });
    const b = sealInput(project.secrets, utf8('b'));
    expect(w.store.getBlob(project.id, b.ref.stored)).toEqual(b.sealed);

    expect(await c.ok('start', args)).toEqual({ job_id });
    expect(w.store.listJobs(project.id)).toHaveLength(1);
    await c.end();
  });

  it('runs the loop a queen runs: start, wait, logs, result, get_file as text and to a path, send, close', async () => {
    const w = world();
    w.donor(donorA);
    const cwd = tempDir();
    writeFileSync(join(cwd, 'notes.md'), 'some notes\n');
    const c = client(w.bridge, cwd);
    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE, files: [{ from: 'notes.md' }] });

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
    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE });
    const started = w.clock.nowMs();
    const view = await w.during(c.ok<{ settled: boolean; state: string }>('wait', { job_id, max_s: 3600 }), 25_000);
    expect(view).toMatchObject({ settled: false, state: 'queued' });
    expect(w.clock.nowMs() - started).toBe(25_000);
    await c.end();
  });

  it('status, stop and workers answer in plain words', async () => {
    const w = world();
    const c = client(w.bridge, tempDir());
    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE });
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
    expect(errorOf(await c.call('start', { run: SUMMARISE, files: [{ from: 'missing.md' }] })).message).toMatch(/cannot read .*missing\.md: ENOENT/);
    expect(errorOf(await c.call('start', { run: SUMMARISE, files: [{ from: cwd, to: '../escape' }] })).code).toBe('bad_request');
    expect(errorOf(await c.call('start', { run: { kind: 'agent', instructions: '' } })).code).toBe('bad_request');

    const { job_id } = await c.ok<{ job_id: string }>('start', { run: SUMMARISE });
    expect(errorOf(await c.call('result', { job_id })).code).toBe('state_conflict');
    await w.clock.advanceAsync(120_000);
    expect(errorOf(await c.call('get_file', { job_id, name: 'blob.bin' })).message).toMatch(/not text: give save_to/);
    expect(errorOf(await c.call('get_file', { job_id, name: 'big.txt' })).code).toBe('too_large');
    expect(errorOf(await c.call('get_file', { job_id, name: 'nope' })).code).toBe('not_found');
    await c.end();
  });
});
