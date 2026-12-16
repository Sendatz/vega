import { parseArgs } from 'node:util';

const options = {
  'record-holds': { type: 'boolean' },
  'recheck-features': { type: 'boolean' },
  json: { type: 'boolean' },
  cwd: { type: 'string' },
  home: { type: 'string' },
  'expected-check': { type: 'string', multiple: true },
  'release-check': { type: 'string', multiple: true },
} as const;

const stringOptionNames = new Set(['cwd', 'home', 'expected-check', 'release-check']);
type ParseTokens = NonNullable<ReturnType<typeof parseArgs>['tokens']>;

function requireOptionCount(tokens: ParseTokens, name: string, count: number): void {
  const actual = tokens.filter((token) => token.kind === 'option' && token.name === name).length;
  if (actual !== count) throw new Error(`Expected ${count} --${name} option(s)`);
}

function requireAtMostOne(tokens: ParseTokens, name: string): void {
  const actual = tokens.filter((token) => token.kind === 'option' && token.name === name).length;
  if (actual > 1) throw new Error(`Repeated --${name} option`);
}

function requireValidStringValue(value: string): void {
  if (value.length === 0 || value.trim() !== value || value.startsWith('-') || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new Error('Invalid hold recording option value');
  }
}

function optionValues(tokens: ParseTokens, name: string): string[] {
  return tokens.flatMap((token) => token.kind === 'option' && token.name === name && token.value !== undefined ? [token.value] : []);
}

function requireDistinct(values: readonly string[]): void {
  if (new Set(values).size !== values.length) throw new Error('Duplicate hold recording check');
}

export function assertHoldRecordingOptions(tokens: readonly string[]): void {
  const parsed = parseArgs({
    args: [...tokens],
    options,
    strict: true,
    allowPositionals: true,
    tokens: true,
  });

  if (parsed.tokens.some((token) => token.kind === 'option-terminator')) throw new Error('The -- terminator is not allowed');
  requireOptionCount(parsed.tokens, 'record-holds', 1);
  requireOptionCount(parsed.tokens, 'recheck-features', 1);
  requireAtMostOne(parsed.tokens, 'json');
  requireAtMostOne(parsed.tokens, 'cwd');
  requireAtMostOne(parsed.tokens, 'home');

  for (const token of parsed.tokens) {
    if (token.kind === 'option' && stringOptionNames.has(token.name)) {
      if (token.value === undefined) throw new Error(`Missing --${token.name} value`);
      requireValidStringValue(token.value);
    }
  }

  const expectedChecks = optionValues(parsed.tokens, 'expected-check');
  const releaseChecks = optionValues(parsed.tokens, 'release-check');
  requireDistinct(expectedChecks);
  requireDistinct(releaseChecks);
  if (releaseChecks.some((name) => expectedChecks.includes(name))) throw new Error('A check cannot appear in both lists');

  const [action, pullRequest, ...extra] = parsed.positionals;
  if (action !== 'watch-post-merge' || pullRequest === undefined || extra.length !== 0 || !/^[1-9][0-9]*$/u.test(pullRequest) || !Number.isSafeInteger(Number(pullRequest))) {
    throw new Error('Expected watch-post-merge and a canonical positive safe decimal PR number');
  }
}
