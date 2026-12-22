// The outside world, as interfaces. Code outside `src/runtime/` never reads the real clock or the
// real random source: it receives these. That is what makes every test repeatable.

export interface Clock {
  nowMs(): number;
  /** Runs `fn` once, `delayMs` from now. Returns a function that cancels it. */
  after(delayMs: number, fn: () => void): () => void;
}

export interface Random {
  bytes(length: number): Uint8Array;
  /** A number in [0, 1). */
  float(): number;
}
