import { parseArgs } from 'node:util';

const resolutionOptions = {
  by: { type: 'string' },
  reason: { type: 'string' },
  'recheck-ref': { type: 'string' },
  home: { type: 'string' },
  cwd: { type: 'string' },
  json: { type: 'boolean' },
} as const;
const sensitiveReferenceKeys = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'secret', 'password', 'credential',
  'credentials', 'auth', 'authorization', 'apikey', 'key', 'sig', 'signature', 'jwt', 'bearer',
]);

function sensitiveReferenceKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/gu, '');
  return sensitiveReferenceKeys.has(normalized) || /(?:token|secret|password|credential|auth|apikey|signature|sig|jwt|bearer)$/u.test(normalized);
}

function parseResolutionTokens(tokens: readonly string[]) {
  return parseArgs({
    args: [...tokens],
    options: resolutionOptions,
    strict: true,
    allowPositionals: true,
    tokens: true,
  });
}

export function parseHoldResolution(tokens: readonly string[]): {
  readonly id: string;
  readonly operator: string;
  readonly reason: string;
  readonly recheckRef: string;
} {
  if (tokens.some((token) => typeof token !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(token))) {
    throw new Error('Invalid hold resolution arguments');
  }
  let parsed: ReturnType<typeof parseResolutionTokens>;
  try {
    parsed = parseResolutionTokens(tokens);
  } catch {
    throw new Error('Invalid hold resolution arguments');
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind === 'option-terminator') throw new Error('Invalid hold resolution arguments');
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error('Invalid hold resolution arguments');
    seen.add(token.name);
  }
  if (parsed.positionals.length !== 2 || parsed.positionals[0] !== 'resolve-hold') {
    throw new Error('Invalid hold resolution arguments');
  }
  const id = parsed.positionals[1];
  const operator = parsed.values.by;
  const reason = parsed.values.reason;
  const recheckRef = parsed.values['recheck-ref'];
  if (id === undefined || !/^(?!0{64})[0-9a-f]{64}$/u.test(id)) {
    throw new Error('Invalid hold resolution arguments');
  }
  if (operator === undefined || !/^(?!-)(?!.*--)[A-Za-z0-9-]{1,39}(?<!-)$/u.test(operator)) {
    throw new Error('Invalid hold resolution arguments');
  }
  if (reason === undefined || reason.trim().length === 0 || reason.trim() !== reason || reason.startsWith('-')) {
    throw new Error('Invalid hold resolution arguments');
  }
  if (recheckRef === undefined || recheckRef.trim() !== recheckRef || recheckRef.startsWith('-')) {
    throw new Error('Invalid hold resolution arguments');
  }
  if (seen.has('home') && !validOptionalValue(parsed.values.home)) throw new Error('Invalid hold resolution arguments');
  if (seen.has('cwd') && !validOptionalValue(parsed.values.cwd)) throw new Error('Invalid hold resolution arguments');
  if (/^sha256:/u.test(recheckRef)) {
    if (!/^sha256:(?!0{64})[0-9a-f]{64}$/u.test(recheckRef)) throw new Error('Invalid hold resolution arguments');
  } else if (!validEvidenceUrl(recheckRef)) {
    throw new Error('Invalid hold resolution arguments');
  }
  return { id, operator, reason, recheckRef };
}

function validOptionalValue(value: string | undefined): boolean {
  return value !== undefined && value.length > 0 && value.trim() === value && !value.startsWith('-');
}

function validEvidenceUrl(value: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  if (/[\s\u0000-\u001f\u007f-\u009f]/u.test(decoded)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username.length > 0 || url.password.length > 0 || url.pathname.length === 0 || url.href !== value) return false;
  const authority = value.slice('https://'.length).split(/[/?#]/u, 1)[0];
  if (authority === undefined || authority.length === 0 || authority.includes('@')) return false;
  const hostname = url.hostname;
  let validHost: boolean;
  if (hostname.startsWith('[')) {
    validHost = /^\[[0-9a-f:]+\]$/iu.test(hostname);
  } else if (/^[0-9.]+$/u.test(hostname)) {
    validHost = /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname) && hostname.split('.').every((part) => Number(part) <= 255);
  } else {
    validHost = hostname.length <= 253 && !hostname.includes('_') && hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label));
  }
  if (!validHost) return false;
  if ([...url.searchParams.keys()].some(sensitiveReferenceKey)) return false;
  const fragment = decodeURIComponent(url.hash.slice(1));
  return !fragment.includes('=') || ![...new URLSearchParams(fragment).keys()].some(sensitiveReferenceKey);
}
