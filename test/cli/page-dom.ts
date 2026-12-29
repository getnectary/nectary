// Just enough of a browser to run the pages: elements that hold text or other elements, as the HTML of the page has
// them, and nothing that reads text as HTML later, so a page that tried would fail.

import { request } from 'node:https';
import { runInNewContext } from 'node:vm';

/** A text by itself, which the page can change where it is. */
class Words {
  data: string;

  constructor(data: string) {
    this.data = data;
  }

  get textContent(): string {
    return this.data;
  }

  all(): El[] {
    return [];
  }
}

export class El {
  id = '';
  className = '';
  type = '';
  value = '';
  hidden = false;
  checked = false;
  disabled = false;
  title = '';
  lang = '';
  placeholder = '';
  ariaLabel = '';
  readonly dataset: Record<string, string> = {};
  readonly tag: string;
  readonly children: Array<El | Words | string> = [];
  private readonly listeners = new Map<string, (event: unknown) => unknown>();

  constructor(tag: string) {
    this.tag = tag;
  }

  append(...inside: Array<El | Words | string>): void {
    this.children.push(...inside);
  }

  prepend(...inside: Array<El | Words | string>): void {
    this.children.unshift(...inside);
  }

  replaceChildren(...inside: Array<El | Words | string>): void {
    this.children.splice(0, this.children.length, ...inside);
  }

  get textContent(): string {
    return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('');
  }

  set textContent(text: string) {
    this.replaceChildren(String(text));
  }

  addEventListener(name: string, listener: (event: unknown) => unknown): void {
    this.listeners.set(name, listener);
  }

  /** Resolves once all that the event started is done. */
  async fire(name: string): Promise<void> {
    await this.listeners.get(name)?.({ preventDefault: () => undefined });
  }

  focus(): void {}

  all(): El[] {
    return [this, ...this.children.flatMap((child) => (typeof child === 'string' ? [] : child.all()))];
  }
}

/** Those that hold nothing, and so have no end. */
const EMPTY = ['meta', 'input', 'path'];

/** The elements of the HTML of a page, each in the one it is in. */
export function elementsOf(html: string): El {
  const root = new El('page');
  const inside = [root];
  const bare = html.replace(/<(style|script)>[\s\S]*?<\/\1>/g, '').replace(/<!doctype html>/, '');
  const text = (written: string): string => written.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  for (const [, end, tag, attributes = '', words] of bare.matchAll(/<(\/?)(\w+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g)) {
    if (words !== undefined) {
      if (words.trim() !== '') inside.at(-1)!.append(text(words));
    } else if (end === '/') {
      const closed = inside.pop()!;
      if (closed.tag !== tag && !EMPTY.includes(tag!)) throw new Error(`</${tag}> closes <${closed.tag}>`);
    } else {
      const element = new El(tag!);
      for (const [, name, value] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
        if (name!.startsWith('data-')) element.dataset[name!.slice(5)] = text(value!);
        else if (value === undefined) Object.assign(element, { [name!]: true });
        else if (name === 'class') element.className = value;
        else if (['id', 'type', 'value', 'title', 'lang', 'placeholder'].includes(name!)) Object.assign(element, { [name!]: text(value) });
        else if (name === 'aria-label') element.ariaLabel = text(value);
      }
      inside.at(-1)!.append(element);
      if (!EMPTY.includes(tag!)) inside.push(element);
    }
  }
  return root;
}

/** What a person has before them: each text by itself, and those that are only in a field or read aloud. */
export function seenIn(element: El): string[] {
  if (element.hidden) return [];
  const { placeholder, ariaLabel } = element;
  return [placeholder, ariaLabel, ...element.children.flatMap((child) => (typeof child === 'string' ? [child] : child instanceof El ? seenIn(child) : [child.data]))].filter((text) => text.trim() !== '');
}

export interface OpenPage {
  /** All of it, from <html>. */
  whole: El;
  /** The parts of the page by id. */
  at: (id: string) => El;
  /** The next refresh. */
  refresh: () => Promise<void>;
  /** Where it sent the browser, if it did. */
  gone: () => string | undefined;
}

/** As a browser told to go on past the warning: the certificate of a node is vouched for by nobody. */
export const pastTheWarning = (url: string, init: RequestInit): Promise<Response> =>
  new Promise((resolve, reject) => {
    const { origin } = new URL(url);
    const headers = { origin, ...(init.headers as Record<string, string>) };
    const call = request(url, { method: init.method ?? 'GET', headers, rejectUnauthorized: false, agent: false }, (answer) => {
      const parts: Buffer[] = [];
      answer.on('data', (part: Buffer) => parts.push(part));
      answer.on('error', reject);
      answer.on('end', () => {
        const heard = new Headers();
        for (let at = 0; at < answer.rawHeaders.length; at += 2) heard.append(answer.rawHeaders[at]!, answer.rawHeaders[at + 1]!);
        resolve(new Response(Buffer.concat(parts), { status: answer.statusCode!, headers: heard }));
      });
    });
    call.on('error', reject);
    call.end(init.body as string | undefined);
  });

/** A browser: what it keeps for a page outlives it. `over`: how it speaks to a node whose certificate no one vouches for. */
export class Browser {
  readonly kept = new Map<string, string>();
  readonly cookies = new Map<string, string>();
  private readonly over: (url: string, init: RequestInit) => Promise<Response>;
  /** The one it is set to. */
  readonly language: string;

  constructor(over: (url: string, init: RequestInit) => Promise<Response> = fetch, language = 'en-GB') {
    this.over = over;
    this.language = language;
  }

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await this.over(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...(cookie === '' ? {} : { cookie }) } });
    for (const one of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(one)!;
      if (/; Max-Age=0;/.test(one)) this.cookies.delete(name!);
      else this.cookies.set(name!, value!);
    }
    return response;
  }
}

/** Runs the page of `url` as a browser that was given `address`, over real HTTP. */
export async function openPage(html: string, address: string, browser = new Browser()): Promise<OpenPage> {
  const { origin, hash, pathname, hostname, port, search } = new URL(address);
  const page = elementsOf(html);
  const whole = page.all().find((one) => one.tag === 'html')!;
  const titled = page.all().find((one) => one.tag === 'title')!;
  // Only the node's page has it.
  const role = page.all().find((one) => one.id === 'add-role');
  if (role !== undefined) role.value = 'worker';
  const at = (id: string): El => page.all().find((one) => one.id === id)!;
  const { kept } = browser;
  const location: { href?: string; [part: string]: string | undefined } = { hash, pathname, origin, hostname, port, search };
  let next: () => Promise<void> = async () => undefined;
  let first!: () => void;
  const started = new Promise<void>((resolve) => (first = resolve));
  runInNewContext(/<script>([\s\S]*)<\/script>/.exec(html)![1]!, {
    document: {
      documentElement: whole,
      getElementById: (id: string) => at(id) ?? null,
      querySelectorAll: (names: string) => page.all().filter((one) => names.split(', ').some((name) => name.slice('[data-'.length, -1) in one.dataset)),
      createElement: (tag: string) => new El(tag),
      createTextNode: (text: string) => new Words(text),
      activeElement: null,
      hidden: false,
      get title() {
        return titled.textContent;
      },
      set title(text: string) {
        titled.textContent = text;
      },
    },
    location,
    URL,
    URLSearchParams,
    history: { replaceState: () => undefined },
    localStorage: { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) },
    sessionStorage: { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) },
    navigator: { language: browser.language },
    crypto,
    TextEncoder,
    btoa,
    fetch: (path: string, init: RequestInit = {}) => browser.fetch(`${origin}/${path}`, { ...init, headers: { ...init.headers, origin } }),
    setTimeout: (fn: () => Promise<void>) => {
      next = fn;
      first();
    },
  });
  await started;
  return { whole, at, refresh: () => next(), gone: () => location.href };
}
