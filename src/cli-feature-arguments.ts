import { parseArgs } from 'node:util';

type FeatureArguments =
  | { readonly action: 'verify-features'; readonly prNumber: number; readonly caller: string }
  | { readonly action: 'check-features'; readonly prNumber: number; readonly mode: 'shadow' | 'enforce' };

const valueOptions = new Set(['home', 'cwd', 'pr', 'base', 'head', 'trunk', 'by', 'mode']);
const allOptions = new Set(['json', ...valueOptions]);
const unsupportedOptions = new Set(['dry-run', 'merge', 'risk-auto']);
const referenceOptions = ['base', 'head', 'trunk'] as const;
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/u;

function optionName(token: string): string | undefined {
  if (!token.startsWith('--')) return undefined;
  const equals = token.indexOf('=');
  return token.slice(2, equals < 0 ? undefined : equals);
}

function validateOptionSyntax(tokens: readonly string[]): void {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token === '--') break;
    const name = optionName(token);
    if (name !== undefined && unsupportedOptions.has(name)) throw new Error(`Unsupported feature option --${name}`);
    if (name === 'json' && token.includes('=')) throw new Error('--json does not take a value');
    if (name === undefined || !valueOptions.has(name) || token.includes('=')) continue;
    const value = tokens[index + 1];
    if (value === undefined || value.startsWith('-')) throw new Error(`--${name} requires a value`);
    index += 1;
  }
}

function parsed(tokens: readonly string[]) {
  validateOptionSyntax(tokens);
  const result = (() => {
    try {
      return parseArgs({
        args: [...tokens],
        options: {
          json: { type: 'boolean' },
          home: { type: 'string' },
          cwd: { type: 'string' },
          pr: { type: 'string' },
          base: { type: 'string' },
          head: { type: 'string' },
          trunk: { type: 'string' },
          by: { type: 'string' },
          mode: { type: 'string' },
        },
        strict: true,
        allowPositionals: true,
        tokens: true,
      });
    } catch {
      throw new Error('Invalid feature option syntax');
    }
  })();
  const seen = new Set<string>();
  for (const token of result.tokens) {
    if (token.kind === 'option-terminator') throw new Error('Option terminator is not supported');
    if (token.kind !== 'option') continue;
    if (!allOptions.has(token.name)) throw new Error('Invalid feature option syntax');
    if (seen.has(token.name)) throw new Error(`Duplicate --${token.name} option`);
    seen.add(token.name);
  }
  return result;
}

function requiredValue(value: string | undefined, option: string): string {
  if (value === undefined || value.trim().length === 0 || controlCharacters.test(value)) {
    throw new Error(`--${option} requires a nonblank value`);
  }
  return value;
}

function validateReferences(values: ReturnType<typeof parsed>['values']): void {
  for (const option of ['home', 'cwd'] as const) {
    const value = values[option];
    if (value !== undefined && (value.trim().length === 0 || controlCharacters.test(value))) {
      throw new Error(`Invalid --${option} path`);
    }
  }
  for (const option of referenceOptions) {
    const value = values[option];
    if (value === undefined) continue;
    if (value.trim() !== value || value.trim().length === 0 || value.startsWith('-') || controlCharacters.test(value)) {
      throw new Error(`Invalid --${option} reference`);
    }
  }
}

function parsePullRequest(value: string | undefined): number {
  const pr = requiredValue(value, 'pr');
  if (!/^[1-9][0-9]*$/u.test(pr)) throw new Error('--pr must be a canonical positive decimal integer');
  const number = Number(pr);
  if (!Number.isSafeInteger(number)) throw new Error('--pr must be a safe integer');
  return number;
}

export function parseFeatureArguments(tokens: readonly string[]): FeatureArguments {
  const result = parsed(tokens);
  if (result.positionals.length !== 1) throw new Error('Expected exactly one feature action');
  validateReferences(result.values);
  const prNumber = parsePullRequest(result.values.pr);
  const action = result.positionals[0];
  if (action === 'verify-features') {
    if (result.values.mode !== undefined) throw new Error('--mode is only valid for check-features');
    const caller = requiredValue(result.values.by, 'by');
    if (caller.trim() !== caller || caller.startsWith('-') || caller.includes(',') || controlCharacters.test(caller)) {
      throw new Error('Invalid --by caller identifier');
    }
    return { action, prNumber, caller };
  }
  if (action === 'check-features') {
    if (result.values.by !== undefined) throw new Error('--by is only valid for verify-features');
    const mode = requiredValue(result.values.mode, 'mode');
    if (mode !== 'shadow' && mode !== 'enforce') throw new Error('--mode must be shadow or enforce');
    return { action, prNumber, mode };
  }
  throw new Error('Unknown feature action');
}
