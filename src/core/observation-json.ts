export type ObservationJson =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly problem: 'syntax' | 'number' };

export const INEXACT_NUMBER = 'has a number that cannot be compared exactly; use a string.';

const NUMBER_TOKEN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function decimalForm(text: string): string {
  const [mantissa = '', exponent = '0'] = text.toLowerCase().split('e');
  const [integer = '', fraction = ''] = mantissa.replace('-', '').split('.');
  const digits = `${integer}${fraction}`;
  let start = 0;
  while (digits[start] === '0') start += 1;
  let end = digits.length;
  while (end > start && digits[end - 1] === '0') end -= 1;
  if (start === end) return '0';
  const scale = Number(exponent) - fraction.length + digits.length - end;
  return `${mantissa.startsWith('-') ? '-' : ''}${digits.slice(start, end)}e${scale}`;
}

function isExact(value: number, source: string): boolean {
  if (!Number.isFinite(value)) return false;
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return false;
  return decimalForm(source) === decimalForm(String(value));
}

function endOfString(json: string, opening: number): number {
  let index = opening + 1;
  while (json[index] !== '"') index += json[index] === '\\' ? 2 : 1;
  return index + 1;
}

function hasOnlyExactNumbers(json: string): boolean {
  let index = 0;
  while (index < json.length) {
    if (json[index] === '"') {
      index = endOfString(json, index);
      continue;
    }
    NUMBER_TOKEN.lastIndex = index;
    const token = NUMBER_TOKEN.exec(json)?.[0];
    if (token !== undefined && !isExact(Number(token), token)) return false;
    index += token?.length ?? 1;
  }
  return true;
}

// A reviver makes JSON.parse recurse, so it rejects nesting that would overflow the recursive comparisons in callers.
const keepValue = (_key: string, value: unknown): unknown => value;

export function parseObservationJson(raw: string): ObservationJson {
  let value: unknown;
  try {
    value = JSON.parse(raw, keepValue) as unknown;
  } catch {
    return { ok: false, problem: 'syntax' };
  }
  return hasOnlyExactNumbers(raw) ? { ok: true, value } : { ok: false, problem: 'number' };
}
