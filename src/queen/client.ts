// A bridge that is in another process: the service of this machine. The same calls, with the same answers. What
// belongs to whoever called stays here: the files are read and written by this process, under its user's folders.

import type { AsideEntry, BridgeCalls, FileAnswer, JobView, LogsAnswer, OpenJob, OpenMark, ResultView, SendAnswer, StartAnswer, StartSpec, WaitAnswer, WorkerView } from '../bridge/index.ts';
import { takeName } from '../bridge/index.ts';
import { FileWriter, gather, sizeOf, type Body } from '../node/index.ts';
import type { Random } from '../ports.ts';
import { NectaryError, sha256Hex, toHex, type KeyId } from '../protocol/index.ts';
import { answered, exchange, gone, isGone, type Answered, type Call } from './wire.ts';

/**
 * A file as long as it was said to be, or none. The service tells one file from the next by the sizes it was told first,
 * so one that grew while it was read would have its end taken for the start of the next.
 */
function exactly(path: string, body: Body): Body {
  if (body instanceof Uint8Array) return body;
  const { size } = body;
  const changed = (): NectaryError => new NectaryError('bad_request', `${path} changed while it was read: try again`, { details: { path } });
  return {
    size,
    *read() {
      let sent = 0;
      for (const piece of body.read()) {
        sent += piece.length;
        if (sent > size) throw changed();
        yield piece;
      }
      if (sent < size) throw changed();
    },
  };
}

/** How many services in a row may leave in the middle of one call. */
const MAX_TRIES = 4;

export interface QueenClientOptions {
  /** The folder of the project. */
  project: string;
  /** The socket of a service that runs this code: one is started if there is none. */
  reach: () => Promise<string>;
  random: Random;
  /** Told of what the bridge says for a person to read, one line each. */
  say: (line: string) => void;
}

export class QueenClient implements BridgeCalls {
  private readonly options: QueenClientOptions;

  constructor(options: QueenClientOptions) {
    this.options = options;
  }

  /** Which project it is, and what of it is never passed to a job. */
  project(): Promise<{ id: KeyId; own: string[] }> {
    return this.ask({ call: 'project' });
  }

  start({ files = [], ...spec }: StartSpec): Promise<StartAnswer> {
    // With an id of its own the call can be made again to another service, and it is the same job.
    const requestId = spec.requestId ?? `once-${toHex(this.options.random.bytes(16))}`;
    const listed = files.map(({ path, bytes, archive }) => ({ path, size: sizeOf(bytes), ...(archive === undefined ? {} : { archive }) }));
    return this.ask({ call: 'start', spec: { ...spec, requestId }, files: listed }, files.map(({ path, bytes }) => exactly(path, bytes)));
  }

  status(id: string): Promise<JobView> {
    return this.ask({ call: 'status', id });
  }

  wait(id: string, maxMs?: number): Promise<WaitAnswer> {
    return this.ask({ call: 'wait', id, max_ms: maxMs });
  }

  logs(id: string): Promise<LogsAnswer> {
    return this.ask({ call: 'logs', id });
  }

  open(mark?: OpenMark): Promise<{ jobs: OpenJob[]; mark: OpenMark; cut?: string }> {
    return this.ask({ call: 'open', mark });
  }

  result(id: string): Promise<ResultView> {
    return this.ask({ call: 'result', id });
  }

  async getFile(id: string, name: string, maxBytes?: number): Promise<FileAnswer> {
    const limit = maxBytes === undefined || !Number.isFinite(maxBytes) ? undefined : maxBytes;
    return this.again(async () => {
      const { value, rest } = await this.once<Omit<FileAnswer, 'bytes'>>({ call: 'file', id, name, max_bytes: limit });
      const bytes = await gather(rest);
      if (bytes.length !== value.size || sha256Hex(bytes) !== value.sha256) throw gone('a file came cut');
      return { ...value, bytes };
    });
  }

  async saveFile(id: string, name: string, path: string, overwrite = false): Promise<Omit<FileAnswer, 'bytes'>> {
    return this.again(async () => {
      const { value, rest } = await this.once<Omit<FileAnswer, 'bytes'>>({ call: 'file', id, name });
      const temp = `${path}.${toHex(this.options.random.bytes(4))}.part`;
      const writer = new FileWriter(temp, 0o666);
      try {
        for await (const piece of rest) writer.write(piece);
        if (writer.size !== value.size || writer.finish() !== value.sha256) throw gone('a file came cut');
        if (overwrite) writer.keep(path);
        else takeName(temp, path);
        return value;
      } finally {
        writer.drop();
      }
    });
  }

  send(id: string, text: string): Promise<SendAnswer> {
    return this.ask({ call: 'send', id, text });
  }

  stop(id: string, reason?: string): Promise<JobView> {
    return this.ask({ call: 'stop', id, reason });
  }

  close(id: string): Promise<JobView> {
    return this.ask({ call: 'close', id });
  }

  workers(): Promise<WorkerView[]> {
    return this.ask({ call: 'workers' });
  }

  asking(): Promise<Array<{ donor: KeyId; key: string; online: boolean; accept: string }>> {
    return this.ask({ call: 'asking' });
  }

  meet(): Promise<string[]> {
    return this.ask({ call: 'meet' });
  }

  aside(): Promise<AsideEntry[]> {
    return this.ask({ call: 'aside' });
  }

  async removeAside(ids: string[] | 'all'): Promise<AsideEntry[]> {
    // Not made again when the answer is lost: the entries would be gone already, and it would say there were none.
    return (await this.once<AsideEntry[]>({ call: 'remove_aside', ids })).value;
  }

  private ask<T>(call: Call, bodies: Body[] = []): Promise<T> {
    return this.again(async () => (await this.once<T>(call, bodies)).value);
  }

  /** A service that leaves (it was stopped, or a newer one took its place) is no fault of the call. */
  private async again<T>(act: () => Promise<T>): Promise<T> {
    for (let tries = 1; ; tries += 1) {
      try {
        return await act();
      } catch (thrown) {
        if (!isGone(thrown) || tries >= MAX_TRIES) throw thrown;
      }
    }
  }

  private async once<T>(call: Call, bodies: Body[] = []): Promise<{ value: T; rest: AsyncIterable<Uint8Array> }> {
    const socket = await this.options.reach();
    const { line, rest } = await exchange(socket, '/call', { ...call, project: this.options.project }, bodies);
    const { said } = line as Partial<Answered<T>>;
    for (const one of Array.isArray(said) ? said : []) this.options.say(one);
    return { value: answered<Answered<T>>(line).value, rest };
  }
}
