// The claude adapter as it is, but for the program: in a container it runs `fake-agent.mjs` on Node.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeAdapter, type AgentAdapter } from '../../src/donor/index.ts';

const SOURCE = readFileSync(join(import.meta.dirname, 'fake-agent.mjs'), 'utf8');

export function containedAgent(provider: string, credential: string): AgentAdapter {
  const claude = new ClaudeAdapter({ home: '/nonexistent', env: { ANTHROPIC_BASE_URL: provider, ANTHROPIC_API_KEY: credential } });
  const contained = claude.contained();
  if (typeof contained === 'string') throw new Error(contained);
  return {
    name: 'claude',
    command: (turn) => claude.command(turn),
    env: () => claude.env(),
    reader: () => claude.reader(),
    contained: () => ({
      ...contained,
      inside: (at) => {
        const inside = contained.inside(at);
        return {
          name: 'claude',
          command: (turn) => ['node', '--input-type=module', '--eval', SOURCE, '--', ...inside.command(turn).slice(1)],
          env: () => inside.env(),
          reader: () => inside.reader(),
        };
      },
    }),
  };
}
