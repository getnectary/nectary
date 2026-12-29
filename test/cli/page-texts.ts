// The texts of the pages, taken out of what is served, and what an English one is known by.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

export interface Pair {
  en: string | string[];
  es: string | string[];
}
export interface Texts {
  texts: Record<string, Pair>;
  said: Record<string, Array<{ en: string; es: string }>>;
}

export const PAGES = ['node-page.html', 'worker-page.html', 'queen-page.html'] as const;
export type PageName = (typeof PAGES)[number];

export const CLI = join(import.meta.dirname, '..', '..', 'src', 'cli');
export const sourceOf = (name: string): string => readFileSync(join(CLI, name), 'utf8');

const placeOf = (name: string): RegExp => new RegExp(`const ${name} = (\\{\\n[\\s\\S]*?\\n\\});\\n`);
const placeIn = (file: string): RegExp => placeOf(file === 'face.js' ? 'SHARED' : 'TEXTS');

/** The one place of the texts of a page, or of those that all share. */
export const textsOf = (file: PageName | 'face.js'): Texts => runInNewContext(`(${placeIn(file).exec(sourceOf(file))![1]!})`) as Texts;

/** The script of a page without that place, nor what is only said to who reads the code. */
export function scriptOf(file: PageName | 'face.js'): string {
  const source = sourceOf(file);
  const script = file === 'face.js' ? source : /<script>([\s\S]*)<\/script>/.exec(source)![1]!;
  return script.replace(placeIn(file), '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** What is written in a script between quotes, and in its templates what is around their parts. */
export function literalsIn(script: string): string[] {
  const found: string[] = [];
  const code = script.replace(/(?<=[(,=:?&|!]\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[a-z]*/g, '0');
  let at = 0;
  /** Up to the brace that ends a part of a template, or to the end. */
  const read = (inPart: boolean): void => {
    let deep = 0;
    for (; at < code.length; at += 1) {
      const one = code[at]!;
      if (one === "'" || one === '"') {
        const [whole] = /^(['"])(?:\\.|(?!\1).)*\1/s.exec(code.slice(at))!;
        found.push(whole.slice(1, -1).replace(/\\n/g, ' '));
        at += whole.length - 1;
      } else if (one === '`') {
        let text = '';
        for (at += 1; code[at] !== '`'; at += 1) {
          if (code.startsWith('${', at)) {
            found.push(text);
            text = '';
            at += 2;
            read(true);
          } else if (code[at] === '\\') at += 1;
          else text += code[at];
        }
        found.push(text);
      } else if (one === '{') deep += 1;
      else if (one === '}') {
        if (inPart && deep === 0) return;
        deep -= 1;
      }
    }
  };
  read(false);
  return found.filter((text) => text.trim() !== '');
}

/** Says a sentence of the programs as a page in Spanish does. */
export function spanishOf(page: PageName): (text: string, list: string) => string {
  const own = placeOf('TEXTS').exec(sourceOf(page))![0];
  return runInNewContext(`${sourceOf('face.js')}\n${own}\nown = TEXTS; language = 'es'; retold`) as (text: string, list: string) => string;
}

/** Words that no Spanish sentence of these has. A command is the same in both, and says nothing. */
const ENGLISH = /(?<![\wÀ-ÿ])(the|of|and|or|is|are|was|its|it|for|with|had|not|no longer|nothing|nobody|none|yet|ago|last|this|that|they|which|asks?|says?|free|more|most|sent|back|kept|open|done|failed|refused|running|runs?|queued|leased|ready|busy|worker of|waiting|to|by|in|at|on|from|stop|save|show|given|used|good)(?![\wÀ-ÿ])/i;
const COMMANDS = /nectary (?:worker stop y start|jobs start -- sh -c 'uname -a; date'|(?:invite |worker |node |jobs )?[a-z-]+)(?: <\w+>)?/g;

/** What of these texts is still in English. `data`: what others wrote, which stays as it is. */
export const englishIn = (texts: string[], data: string[] = []): string[] =>
  texts.filter((text) => ENGLISH.test(data.reduce((left, one) => left.replaceAll(one, ''), text).replace(COMMANDS, '')));
