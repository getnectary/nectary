// The pages of Nectary as one thing: each is a file of HTML with what only it has, and takes in the style and the
// script that all share when it is served. One file goes to the browser, and nothing else is loaded.

import { readFileSync } from 'node:fs';

const beside = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
const HERE = '/* face */';

export function pageHtml(name: 'queen-page.html' | 'node-page.html' | 'worker-page.html'): string {
  const [head, style, rest, ...more] = beside(name).split(HERE);
  if (style === undefined || rest === undefined || more.length > 0) throw new Error(`${name} must take the face once in its style and once in its script`);
  return `${head}${beside('face.css')}${style}${beside('face.js')}${rest}`;
}
