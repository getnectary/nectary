// The claude adapter as it is, but for the program: in a container it runs `fake-agent.mjs` on Node.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeAdapter, CodexAdapter, type AgentAdapter, type AgentTurn, type InsideContainer } from '../../src/worker/index.ts';

const SOURCE = readFileSync(join(import.meta.dirname, 'fake-agent.mjs'), 'utf8');

/** With a subscription's login, which goes into the container. */
export const LOGIN = 'CLAUDE_CODE_OAUTH_TOKEN';
export function loggedInAgent(login: string): AgentAdapter {
  const claude = new ClaudeAdapter({ home: '/nonexistent', env: { [LOGIN]: login } });
  const contained = claude.contained();
  if (typeof contained === 'string' || !('secrets' in contained)) throw new Error('not given its login');
  return {
    name: 'claude',
    command: (turn) => claude.command(turn),
    env: () => claude.env(),
    reader: () => claude.reader(),
    contained: () => ({ ...contained, inside: ({ home }: { home: string }) => asFake(contained.inside({ home })) }),
  };
}

/** Codex with the ChatGPT login of `folder`; in a container, `fake-codex.mjs`. */
export function codexWithLogin(folder: string): AgentAdapter {
  const codex = new CodexAdapter({ home: '/nonexistent', env: { CODEX_HOME: folder } });
  const contained = codex.contained();
  if (typeof contained === 'string' || !('secrets' in contained)) throw new Error('not given its login');
  const source = readFileSync(join(import.meta.dirname, 'fake-codex.mjs'), 'utf8');
  return {
    name: 'codex',
    command: (turn) => codex.command(turn),
    env: () => codex.env(),
    reader: () => codex.reader(),
    contained: () => ({
      ...contained,
      inside: (at: Pick<InsideContainer, 'home'>) => {
        const inside = contained.inside(at);
        return { name: 'codex', command: (turn: AgentTurn) => ['node', '--input-type=module', '--eval', source, '--', ...inside.command(turn).slice(1)], env: () => inside.env(), stdin: (turn: AgentTurn) => inside.stdin!(turn), reader: () => inside.reader() };
      },
    }),
  };
}

function asFake(inside: AgentAdapter): AgentAdapter {
  return {
    name: 'claude',
    command: (turn) => ['node', '--input-type=module', '--eval', SOURCE, '--', ...inside.command(turn).slice(1)],
    env: () => inside.env(),
    reader: () => inside.reader(),
  };
}

export function containedAgent(provider: string, credential: string): AgentAdapter {
  const claude = new ClaudeAdapter({ home: '/nonexistent', env: { ANTHROPIC_BASE_URL: provider, ANTHROPIC_API_KEY: credential } });
  const contained = claude.contained();
  if (typeof contained === 'string' || 'secrets' in contained) throw new Error('its credential does not stay outside');
  return {
    name: 'claude',
    command: (turn) => claude.command(turn),
    env: () => claude.env(),
    reader: () => claude.reader(),
    contained: () => ({ ...contained, inside: (at: InsideContainer) => asFake(contained.inside(at)) }),
  };
}
