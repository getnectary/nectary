// What the tools, the commands and the status line ask of a bridge. The bridge itself answers it, and so does a
// client of the service that holds the bridge: whoever calls does not know which of the two it has.

import type { Bridge } from './bridge.ts';

type Later<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => R | Promise<R> : never };

export type BridgeCalls = Pick<Bridge, 'start' | 'status' | 'wait' | 'logs' | 'open' | 'result' | 'getFile' | 'saveFile' | 'send' | 'stop' | 'close' | 'workers' | 'asking' | 'meet'> &
  Later<Pick<Bridge, 'aside' | 'removeAside'>>;
