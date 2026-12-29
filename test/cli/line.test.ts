import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FRESH_MS, PATIENCE_MS, statusLine } from '../../src/cli/line.ts';
import { workerA, SUMMARISE, world } from '../bridge/world.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-line-'));
  dirs.push(dir);
  const w = world();
  // Each call is a new process: a bridge that remembers nothing.
  const line = () => w.during(statusLine(w.bridgeOver(), dir, w.clock), 0);
  return { ...w, dir, line };
}

describe('status line', () => {
  it('shows each open job with its state and last line, and nothing once it ended', async () => {
    const w = setup();
    expect(await w.line()).toBe('');
    w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.clock.advanceAsync(25_000);
    expect(await w.line()).toMatch(new RegExp(`^${job_id.slice(0, 8)} Running on worker \\w+ for .*, last output .* ago\\. \\| reading notes\\n$`));
    await w.clock.advanceAsync(60_000);
    expect(await w.line()).toBe('');
  });

  it('shows a done job again when a follow-up sets it going', async () => {
    const w = setup();
    w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.clock.advanceAsync(90_000);
    expect(await w.line()).toBe('');
    await w.bridge.send(job_id, 'more');
    await w.clock.advanceAsync(FRESH_MS);
    expect(await w.line()).toContain(job_id.slice(0, 8));
  });

  it('asks the node once for calls close together, and reads only new events after', async () => {
    const w = setup();
    await w.bridge.start({ run: SUMMARISE });
    await w.line();
    const before = w.link.calls.length;
    await w.line();
    expect(w.link.calls.length).toBe(before);
    await w.clock.advanceAsync(FRESH_MS);
    await w.line();
    expect(w.link.calls.slice(before).map((call) => call.call)).toEqual(['events', 'status']);
  });

  it('does not wait for a slow node, and shows what it last said', async () => {
    const w = setup();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.line();
    await w.clock.advanceAsync(FRESH_MS);
    const never = { open: () => new Promise<never>(() => undefined) };
    const shown = await w.during(statusLine(never, w.dir, w.clock), PATIENCE_MS);
    expect(shown).toMatch(new RegExp(`^the Nectary node does not answer.*\\n${job_id.slice(0, 8)} Queued`));
    w.link.reachable = false;
    expect(await w.line()).toBe(shown);
  });
});
