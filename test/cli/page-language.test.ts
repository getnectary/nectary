// What the pages say, in both languages: each text beside its pair, none anywhere else, and the sentences that the
// programs make in English known to the page that shows them.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { explain, reasonWords } from '../../src/bridge/index.ts';
import { letWords, wants, type Ask } from '../../src/cli/approvals.ts';
import { workerEventText } from '../../src/cli/worker-view.ts';
import type { JobStatus, WaitReason } from '../../src/node/index.ts';
import { ALL_SEALED_REASONS, JOB_STATES, SEALED_REASONS_BY_STATUS, type KeyId } from '../../src/protocol/index.ts';
import { T0 } from '../../src/testkit/index.ts';
import { elementsOf } from './page-dom.ts';
import { CLI, englishIn, literalsIn, PAGES, scriptOf, sourceOf, spanishOf, textsOf, type PageName } from './page-texts.ts';

const FILES = [...PAGES, 'face.js'] as const;
/** Names, which are the same in any language. */
const NAMES = ['nectary', 'Claude Code', 'Kimi', 'Codex', 'Gemini CLI', 'OpenCode', 'Qwen Code'];
/** The pieces of a pattern, and the example of an address. */
const NOT_WORDS = ['\\\\$&', '[\\\\d.]+(?:ms|s|m|h)(?: \\\\d+[ms])?', '[data-text], [data-label], [data-hint]', 'https://192.168.1.5'];
const KEY = `ed25519:${'A'.repeat(43)}` as KeyId;
const OTHER = `ed25519:${'B'.repeat(43)}` as KeyId;

const forms = (text: string | string[]): string[] => [text].flat();
const partsOf = (text: string): string[] => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();
const commandsOf = (text: string): string[] => (text.match(/\b(nectary (?:invite|join|node|worker|page|queen|top|jobs|allow)|docker (?:logs|exec)[a-z -]*|ipconfig getifaddr en0|hostname -I|needs\.\w+|worker_said|node_said)/g) ?? []).map((one) => one.split(' ').slice(0, 2).join(' ')).sort();

describe.each(FILES)('the texts of %s', (file) => {
  const { texts, said } = textsOf(file);

  it('are each in both languages, with the same parts and the same commands', () => {
    for (const [name, pair] of [...Object.entries(texts), ...Object.values(said).flat().map((pair) => [pair.en, pair] as const)]) {
      expect(Object.keys(pair).sort(), name).toEqual(['en', 'es']);
      for (const one of [pair.en, pair.es]) {
        if (Array.isArray(one)) expect(one, name).toHaveLength(2);
        for (const form of forms(one)) expect(form.trim(), name).not.toBe('');
      }
      const [en] = forms(pair.en);
      for (const form of [...forms(pair.en), ...forms(pair.es)]) {
        expect(partsOf(form), name).toEqual(partsOf(en!));
        expect(commandsOf(form), name).toEqual(commandsOf(en!));
      }
    }
  });

  it('are in Spanish where they say so', () => {
    const spanish = [...Object.values(texts), ...Object.values(said).flat()].filter((pair) => pair !== texts.language_other).flatMap((pair) => forms(pair.es));
    expect(englishIn(spanish.map((text) => text.replace(/\{\w+\}/g, '')))).toEqual([]);
  });
});

describe('nothing for a person is written elsewhere', () => {
  it.each(PAGES)('in the HTML of %s', (file) => {
    const page = elementsOf(sourceOf(file));
    const loose = page.all().flatMap((one) => [...one.children.filter((child) => typeof child === 'string').map((text) => (text as string).trim()), one.ariaLabel, one.placeholder, one.title]).filter((text) => text !== '' && !NAMES.includes(text));
    expect(loose).toEqual([]);
    expect(sourceOf(file)).not.toMatch(/<[^>]*\b(alt|aria-description|aria-roledescription)=/);
    // The other parts of a text are given beside its name, and are commands.
    const beside = page.all().flatMap(({ dataset: { text: _text, label: _label, hint: _hint, ...parts } }) => Object.values(parts));
    for (const part of beside) expect(part).toMatch(/^nectary /);
  });

  it.each(FILES)('in the script of %s', (file) => {
    const html = PAGES.map(sourceOf).join('\n');
    const known = new Set([
      ...[...`${sourceOf('face.css')}\n${html}`.matchAll(/[.#]([a-z][\w-]*)/g)].map(([, name]) => name!),
      ...[...html.matchAll(/\bid="([\w-]+)"/g)].map(([, id]) => id!),
      ...FILES.flatMap((one) => [...Object.keys(textsOf(one).texts), ...Object.keys(textsOf(one).said)]).flatMap((name) => [name, name.split('_')[0]!]),
      ...JOB_STATES,
      // What is not read but done: tags, events, calls, their fields and what they carry.
      ...'use strict div span button p code pre h2 h3 a b option click submit change GET POST Bearer application json content-type Content enter leave door state keys invitations address line job file go places allow token ticket once always stop give take_back let_in block worker queen any host agent command open'.split(' '),
      ...'SHA-256 nectary2 nectary-token nectary-language ed25519 claude kimi codex gemini opencode qwen agent any-command open-page let-in https MB GB KB B min ms undefined string es en on name m s idle page example how count add nectary Nectary id lend-queen may lend take-back save'.split(' '),
    ]);
    const script = scriptOf(file);
    const COMMAND = /^(nectary (node page|worker page|queen|join)|nectary jobs start -- sh -c 'uname -a; date')\s*$/;
    const strange = literalsIn(script).filter((text) => !COMMAND.test(text) && !NOT_WORDS.includes(text) && (text.match(/[A-Za-zÀ-ÿ][\wÀ-ÿ-]*/g) ?? []).some((word) => !known.has(word) && !known.has(word.replace(/[-_]$/, ''))));
    expect(strange).toEqual([]);
  });

  it.each(PAGES)('and %s asks for no text that is not there, nor keeps one that it does not say', (file) => {
    const own = textsOf(file);
    const shared = textsOf('face.js');
    const source = sourceOf(file);
    const code = scriptOf(file);
    const inHtml = [...source.matchAll(/data-(?:text|label|hint)="(\w+)"/g)].map(([, name]) => name!);
    const inCode = [...`${code}\n${scriptOf('face.js')}`.matchAll(/\bsay\('(\w+)'/g)].map(([, name]) => name!);
    for (const name of [...inHtml, ...inCode]) expect(own.texts[name] ?? shared.texts[name], name).toBeDefined();
    // One of a list is asked for by the name of the list, as in `state_${state}`.
    for (const name of Object.keys(own.texts)) {
      const list = name.split('_')[0]!;
      const told = inHtml.includes(name) || code.includes(`'${name}'`) || new RegExp(`\`${list}_\\$\\{|wordFor\\('${list}'`).test(code) || (name.endsWith('_for') && code.includes("'_for'"));
      expect(told, name).toBe(true);
    }
    for (const name of Object.keys(own.texts)) expect(shared.texts, name).not.toHaveProperty([name]);
  });
});

describe('the sentences that the programs make', () => {
  const told = (page: PageName, list: string, sentences: string[], data: string[] = []): void => {
    const say = spanishOf(page);
    for (const sentence of sentences) {
      const said = say(sentence, list);
      expect(said, sentence).not.toBe(sentence);
      expect(englishIn([said], data), sentence).toEqual([]);
    }
  };

  it('of why a job ended, in full and in short', () => {
    told('queen-page.html', 'reason', ALL_SEALED_REASONS.map(reasonWords));
    told('node-page.html', 'cause', ALL_SEALED_REASONS.map((reason) => reason.replaceAll('_', ' ')));
  });

  it('of what happened on a worker', () => {
    const about = { job_id: 'a'.repeat(32), queen: KEY, at_ms: T0 };
    const ends = Object.entries(SEALED_REASONS_BY_STATUS).flatMap(([status, reasons]) => [undefined, ...reasons].flatMap((reason) => [0, 2].map((seq) => ({ ...about, kind: 'ended', seq, status, ran_ms: 65_000, ...(reason === undefined ? {} : { reason }) }))));
    const events = [
      ...ends,
      { ...about, kind: 'started', seq: 0 },
      { ...about, kind: 'started', seq: 3 },
      ...ALL_SEALED_REASONS.map((reason) => ({ ...about, kind: 'refused', reason })),
      { ...about, kind: 'restored', phase: 'idle' },
      { ...about, kind: 'restored', phase: 'sending' },
      { ...about, kind: 'withdrawn' },
      { ...about, kind: 'cancelled' },
    ] as unknown as Array<Parameters<typeof workerEventText>[0]>;
    told('worker-page.html', 'event', events.map(workerEventText));
  });

  it('of what a job asks and what it was let', () => {
    const all: Ask = { job_id: 'a'.repeat(32), queen: KEY, hosts: ['a.example', 'b.example'], image: 'gcc', setup: 'x\ny' };
    const { image: _image, setup: _setup, ...hosts } = all;
    const { setup: _other, ...two } = all;
    const asks = [all, hosts, two, { ...all, hosts: [] }, { ...two, hosts: [] }];
    told('worker-page.html', 'want', asks.flatMap((ask) => [wants(ask), letWords(ask, 'always', false)]));
    expect(spanishOf('worker-page.html')(wants(all), 'want')).toBe('llegar a a.example, b.example, y ejecutarse en la imagen gcc, y ejecutar un setup de 2 línea(s) sobre su imagen, con permiso para instalar');
  });

  it('of the state of a job, whatever it is and whatever keeps it there', () => {
    const status = (more: object): JobStatus => ({ job_id: 'a'.repeat(32), state: 'queued', since_ms: T0, in_state_ms: 65_500, attempts_used: 1, timeline: [], ...more }) as unknown as JobStatus;
    const REASONS: Record<WaitReason, true> = { busy: true, offline: true, ready: true, adapter_paused: true, refused_before: true, denied_by_job: true, queen_not_accepted: true, kind_not_offered: true, no_such_adapter: true, sandbox_not_offered: true, no_such_image: true, setup_not_allowed: true, docker_not_given: true, not_enough_resources: true, over_limits: true, host_not_allowed: true };
    const waits = [
      ...Object.keys(REASONS).map((reason) => ({ reason })),
      ...ALL_SEALED_REASONS.map((refused) => ({ reason: 'refused_before', refused })),
      { reason: 'over_limits', over: [{ need: 'max_wall_s', asked: 7200, most: 3600 }, { need: 'max_out_bytes', asked: 2048, most: 1024 }] },
      { reason: 'not_enough_resources', missing: ['a card'] },
    ].map((one) => ({ worker: KEY, last_seen_ms: T0, ...one }));
    const two = [...waits.slice(0, 5), { worker: OTHER, last_seen_ms: T0, reason: 'adapter_paused' }];
    const beat = (worker: object) => ({ worker: KEY, stalled: false, ...worker });
    const kept = [undefined, null, { worker: KEY, until_ms: null }, { worker: KEY, until_ms: T0 + 3_600_000 }];
    const last = (more: object) => ({ worker: KEY, seq: 0, status: 'failed', message: 'x', started_at_ms: T0, finished_at_ms: T0 + 90_000, timings: { fetch_ms: 1500, start_ms: 20, run_ms: 80_000, collect_ms: 3000 }, ...more }) as unknown as Parameters<typeof explain>[1];
    const sentences = [
      explain(status({}), null, null),
      ...waits.flatMap((one) => [0, 1].map((runnable_by) => explain(status({ waiting: { runnable_by, workers: [one] } }), null, null))),
      explain(status({ waiting: { runnable_by: 2, workers: two } }), null, null),
      explain(status({ waiting: { runnable_by: 2, workers: two, kept_for: { worker: KEY, until_ms: T0 + 200_000 } } }), null, null),
      explain(status({ waiting: { runnable_by: 2, workers: [...waits.slice(0, 1), { worker: OTHER, last_seen_ms: T0, reason: 'ready' }], kept_for: { worker: KEY, until_ms: T0 + 200_000 } } }), null, null),
      explain(status({ state: 'leased' }), null, null),
      explain(status({ state: 'leased', worker: beat({ progress: { phase: 'starting', tail: 'nectary: waiting' } }) }), null, null),
      explain(status({ state: 'running' }), null, null),
      ...[{}, { quiet_ms: 5000 }, { quiet_ms: 500_000, stalled: true }].flatMap((worker) => ['', 'nectary: fetching inputs\n', 'nectary: pulling image gcc\n'].map((tail) => explain(status({ state: 'running', worker: beat({ ...worker, progress: { phase: 'running', tail } }) }), null, null))),
      ...[null, last({ status: 'done' })].map((one) => explain(status({ state: 'done' }), one, null, '', 2)),
      explain(status({ state: 'done' }), null, 'bad_signature'),
      explain(status({ state: 'failed' }), null, 'hash_mismatch'),
      ...kept.flatMap((folder) => [null, last({ reason: 'agent_crashed' }), last({ reason: 'policy_image', status: 'refused', message: '', seq: 1 })].map((one) => explain(status({ state: 'failed', ...(folder === undefined ? {} : { kept: folder }) }), one, null))),
      ...(['lost', 'expired', 'cancelled', 'closed'] as const).map((state) => explain(status({ state }), null, null)),
    ].flatMap(({ summary }) => summary.split(/(?<=\.) /));
    told('queen-page.html', 'summary', [...new Set(sentences)]);
    const [queued] = explain(status({ waiting: { runnable_by: 2, workers: two } }), null, null).summary.split(/(?<=\.) (?=[A-Z])/);
    expect(spanishOf('queen-page.html')(queued!, 'summary')).toMatch(/^En cola desde hace 1 min 5 s: el worker \w+ está ocupado con otro trabajo; el worker \w+ está desconectado; .*; el worker \w+ tiene en pausa/);
  });

  it('are still made as the pages know them, those that no function gives', () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : name.endsWith('.ts') ? [readFileSync(join(dir, name), 'utf8')] : []));
    const programs = files(join(CLI, '..')).join('\n');
    const pieces = textsOf('worker-page.html').said.event!.flatMap(({ en }) => en.replace('nectary-general:', '').split(/\{\w+\}/)).filter((piece) => piece.length > 12);
    // An event has its state between the job and the time, and a leave where it is said: made of parts, and tried above.
    const made = /^ (done|failed|timeout|refused) in |^ carried over|^ waits, for|^: it asks to|^\. Yes is said|^every job from now on, for|^: said on its page|^: policy reloaded|still using the previous policy|: a job that names no image runs in|^ stopped: its|passwords from anybody for/;
    expect(pieces.filter((piece) => !made.test(piece) && !programs.includes(piece.trim()))).toEqual([]);
    for (const piece of ['carried over from before the worker stopped: ', 'it asks to ', 'Yes is said ', 'every job from now on', ': said on its page', 'reloaded', 'still using the previous ', ': a job that names no image runs in ', 'was taken out of the policy']) expect(programs).toContain(piece);
  });

  it('are told whole, and one that is not known stays as it came', () => {
    const say = spanishOf('worker-page.html');
    expect(say('job aaaaaaaa (follow-up 2) failed in 1m 5s: the command exited with an error', 'event')).toBe('job aaaaaaaa (continuación 2) falló en 1 min 5 s: el comando acabó con error');
    expect(say('job aaaaaaaa started, for laptop', 'event')).toBe('job aaaaaaaa empezó, para laptop');
    expect(say('job aaaaaaaa started, for queen ab12', 'event')).toBe('job aaaaaaaa empezó, para la queen ab12');
    expect(say('something new', 'event')).toBe('something new');
    // What others wrote is put in once, and never taken for a part.
    expect(say('the node refuses this worker: {error} $& {file}', 'event')).toBe('el nodo rechaza a este worker: {error} $& {file}');
  });
});
