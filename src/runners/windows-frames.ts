import { isUtf8 } from 'node:buffer';

export interface RelayRequest {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean | undefined;
  readonly stdin?: 'ignore' | undefined;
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
const MAX_EXIT_CODE = 4_294_967_295;
const FRAME_KEYS = ['type', 'channel', 'data', 'code', 'signal'];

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

function decodeLine(line: Buffer): string {
  if (!isUtf8(line)) throw invalid();
  return line.toString('utf8');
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
    push: (chunk: Buffer): Buffer[] => {
      const lines: Buffer[] = [];
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        take(chunk.subarray(start, end));
        lines.push(Buffer.concat(parts));
        parts = [];
        size = 0;
        start = end + 1;
      }
      take(chunk.subarray(start));
      return lines;
    },
  };
}

export function encodeRequest({ command, args, cwd, env, windowsVerbatimArguments, stdin }: RelayRequest): string {
  return `${JSON.stringify({ command, args, cwd, env, windowsVerbatimArguments, stdin })}\n`;
}

function parseRequest(line: string): RelayRequest {
  const { command, args, cwd, env, windowsVerbatimArguments, stdin, ...rest } = parseObject(line);
  if (
    typeof command !== 'string' || typeof cwd !== 'string' || !isEnvironment(env)
    || (args !== undefined && !isStrings(args))
    || (windowsVerbatimArguments !== undefined && typeof windowsVerbatimArguments !== 'boolean')
    || (stdin !== undefined && stdin !== 'ignore')
    || Object.keys(rest).length > 0
  ) throw invalid();
  return {
    command, args, cwd, env, windowsVerbatimArguments,
    ...(stdin === undefined ? {} : { stdin: 'ignore' as const }),
  };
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
      return parseRequest(decodeLine(line));
    },
  };
}

export function encodeFrame(frame: RelayFrame): string {
  const message = frame.type === 'output' ? { ...frame, data: frame.data.toString('base64') } : frame;
  return `${JSON.stringify(message, FRAME_KEYS)}\n`;
}

function toFrame({ type, channel, data, code, signal }: Record<string, unknown>): RelayFrame | undefined {
  if (type === 'ready') return { type };
  if (type === 'output' && (channel === 'stdout' || channel === 'stderr') && typeof data === 'string' && data !== '') {
    return { type, channel, data: Buffer.from(data, 'base64') };
  }
  if (type === 'exit' && typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= MAX_EXIT_CODE) {
    return { type, code };
  }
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
  const accept = (line: Buffer): RelayFrame => {
    const frame = parseFrame(decodeLine(line));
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
      if (state === 'complete') return;
      state = 'failed';
      throw invalid();
    },
  };
}
