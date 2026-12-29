// The policy as a file its owner edits while the worker runs.

import type { Policy } from './policy.ts';
import { WatchedFile, type WatchedFileOptions } from './watched-file.ts';

export type PolicyFileOptions = Omit<WatchedFileOptions<Policy>, 'what' | 'note'>;

export class PolicyFile extends WatchedFile<Policy> {
  constructor(options: PolicyFileOptions) {
    super({
      ...options,
      what: 'policy',
      note: (next, before) => (next.cache_bytes !== before.cache_bytes ? ' (cache_bytes changes at the next start)' : ''),
    });
  }
}
