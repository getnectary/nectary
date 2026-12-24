// Just enough of a browser to run the node's page: elements that hold text or other elements, and
// nothing that reads text as HTML, so a page that tried would fail.

import { runInNewContext } from 'node:vm';

export class El {
  id = '';
  className = '';
  type = '';
  value = '';
  hidden = false;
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
}

/** Runs the page of `url` as a browser that was given `address`, over real HTTP. */
export async function openPage(html: string, address: string): Promise<OpenPage> {
  const { origin, hash, pathname } = new URL(address);
  const fixed = [...html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)].map(([, tag, id]) => Object.assign(new El(tag!), { id: id! }));
  fixed.find((one) => one.id === 'notice')!.hidden = true;
  // Only the node's page has it.
  const role = fixed.find((one) => one.id === 'add-role');
  if (role !== undefined) role.value = 'donor';
  const at = (id: string): El => fixed.flatMap((one) => one.all()).find((one) => one.id === id)!;
  const kept = new Map<string, string>();
  let next: () => Promise<void> = async () => undefined;
  let first!: () => void;
  const started = new Promise<void>((resolve) => (first = resolve));
  runInNewContext(/<script>([\s\S]*)<\/script>/.exec(html)![1]!, {
    document: { getElementById: (id: string) => at(id) ?? null, createElement: (tag: string) => new El(tag), activeElement: null, hidden: false },
    location: { hash, pathname },
    history: { replaceState: () => undefined },
    sessionStorage: { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) },
    navigator: {},
    crypto,
    TextEncoder,
    btoa,
    fetch: (path: string, init: RequestInit) => fetch(`${origin}/${path}`, { ...init, headers: { ...init.headers, origin } }),
    setTimeout: (fn: () => Promise<void>) => {
      next = fn;
      first();
    },
  });
  await started;
  return { at, refresh: () => next() };
}
