// Just enough of a browser to run the node's page: elements that hold text or other elements, and
// nothing that reads text as HTML, so a page that tried would fail.

import { request } from 'node:https';
import { runInNewContext } from 'node:vm';

export class El {
  id = '';
  className = '';
  type = '';
  value = '';
  hidden = false;
  checked = false;
  disabled = false;
  title = '';
  readonly tag: string;
  readonly children: Array<El | string> = [];
  private readonly listeners = new Map<string, (event: unknown) => unknown>();

  constructor(tag: string) {
    this.tag = tag;
  }

  append(...inside: Array<El | string>): void {
    this.children.push(...inside);
  }

  replaceChildren(...inside: Array<El | string>): void {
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

export interface OpenPage {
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

  constructor(over: (url: string, init: RequestInit) => Promise<Response> = fetch) {
    this.over = over;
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
  const fixed = [...html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"[^>]*>/g)].map(([whole, tag, id]) => Object.assign(new El(tag!), { id: id!, hidden: / hidden>$/.test(whole), checked: / checked\b/.test(whole) }));
  // Only the node's page has it.
  const role = fixed.find((one) => one.id === 'add-role');
  if (role !== undefined) role.value = 'donor';
  const at = (id: string): El => fixed.flatMap((one) => one.all()).find((one) => one.id === id)!;
  const { kept } = browser;
  const location: { href?: string; [part: string]: string | undefined } = { hash, pathname, origin, hostname, port, search };
  let next: () => Promise<void> = async () => undefined;
  let first!: () => void;
  const started = new Promise<void>((resolve) => (first = resolve));
  runInNewContext(/<script>([\s\S]*)<\/script>/.exec(html)![1]!, {
    document: { getElementById: (id: string) => at(id) ?? null, createElement: (tag: string) => new El(tag), activeElement: null, hidden: false },
    location,
    URL,
    URLSearchParams,
    history: { replaceState: () => undefined },
    localStorage: { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) },
    sessionStorage: { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) },
    navigator: {},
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
  return { at, refresh: () => next(), gone: () => location.href };
}
