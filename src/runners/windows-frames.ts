export interface RelayRequest {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean | undefined;
}

export type RelayFrame =
  | { readonly type: 'ready' }
  | { readonly type: 'output'; readonly channel: 'stdout' | 'stderr'; readonly data: Buffer }
  | { readonly type: 'exit'; readonly code: number }
  | { readonly type: 'signal'; readonly signal: string }
  | { readonly type: 'error'; readonly code: string | null };

export const OUTPUT_BYTES = 65_536;
const FRAME_BYTES = 131_072;
const REQUEST_BYTES = 4_194_304;

const invalid = (): Error => new Error('Invalid relay message');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isEnvironment(value: unknown): value is Record<string, string> {
  return isRecord(value) && isStrings(Object.values(value));
}

function parseObject(line: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw invalid();
  }
  if (!isRecord(value)) throw invalid();
  return value;
}

function createLineReader(limit: number) {
  let parts: Buffer[] = [];
  let size = 0;
  const take = (part: Buffer): void => {
    size += part.length;
    if (size > limit) throw invalid();
    if (part.length > 0) parts.push(part);
  };
  return {
    pending: (): boolean => size > 0,
    push: (chunk: Buffer): string[] => {
      const lines: string[] = [];
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        take(chunk.subarray(start, end));
        lines.push(Buffer.concat(parts).toString('utf8'));
        parts = [];
        size = 0;
        start = end + 1;
      }
      take(chunk.subarray(start));
      return lines;
    },
  };
}

export function encodeRequest({ command, args, cwd, env, windowsVerbatimArguments }: RelayRequest): string {
  return `${JSON.stringify({ command, args, cwd, env, windowsVerbatimArguments })}\n`;
}

function parseRequest(line: string): RelayRequest {
  const { command, args, cwd, env, windowsVerbatimArguments, ...rest } = parseObject(line);
  if (
    typeof command !== 'string' || typeof cwd !== 'string' || !isEnvironment(env)
    || (args !== undefined && !isStrings(args))
    || (windowsVerbatimArguments !== undefined && typeof windowsVerbatimArguments !== 'boolean')
    || Object.keys(rest).length > 0
  ) throw invalid();
  return { command, args, cwd, env, windowsVerbatimArguments };
}

export function createRequestReader(): { readonly push: (chunk: Buffer) => RelayRequest | undefined } {
  const lines = createLineReader(REQUEST_BYTES);
  let received = false;
  return {
    push: (chunk) => {
      if (received) throw invalid();
      const [line, ...extra] = lines.push(chunk);
      if (line === undefined) return undefined;
      received = true;
      if (extra.length > 0 || lines.pending()) throw invalid();
      return parseRequest(line);
    },
  };
}

export function encodeFrame(frame: RelayFrame): string {
  const message = frame.type === 'output' ? { ...frame, data: frame.data.toString('base64') } : frame;
  return `${JSON.stringify(message)}\n`;
}

function toFrame({ type, channel, data, code, signal }: Record<string, unknown>): RelayFrame | undefined {
  if (type === 'ready') return { type };
  if (type === 'output' && (channel === 'stdout' || channel === 'stderr') && typeof data === 'string' && data !== '') {
    return { type, channel, data: Buffer.from(data, 'base64') };
  }
  if (type === 'exit' && typeof code === 'number' && Number.isInteger(code)) return { type, code };
  if (type === 'signal' && typeof signal === 'string' && /^SIG[A-Z0-9]+$/.test(signal)) return { type, signal };
  if (type === 'error' && (typeof code === 'string' || code === null)) return { type, code };
  return undefined;
}

function parseFrame(line: string): RelayFrame {
  const frame = toFrame(parseObject(line));
  if (frame === undefined || encodeFrame(frame) !== `${line}\n`) throw invalid();
  return frame;
}

export function createFrameReader(): { readonly push: (chunk: Buffer) => RelayFrame[]; readonly end: () => void } {
  const lines = createLineReader(FRAME_BYTES);
  let state: 'starting' | 'running' | 'complete' | 'failed' = 'starting';
  const accept = (line: string): RelayFrame => {
    const frame = parseFrame(line);
    if (state === 'complete' || (state === 'starting') !== (frame.type === 'ready')) throw invalid();
    state = frame.type === 'ready' || frame.type === 'output' ? 'running' : 'complete';
    return frame;
  };
  return {
    push: (chunk) => {
      if (state === 'failed') throw invalid();
      try {
        const frames = lines.push(chunk).map(accept);
        if (state === 'complete' && lines.pending()) throw invalid();
        return frames;
      } catch (error) {
        state = 'failed';
        throw error;
      }
    },
    end: () => {
      if (state !== 'complete') throw invalid();
    },
  };
}
