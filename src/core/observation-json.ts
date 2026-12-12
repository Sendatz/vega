export type ObservationJson =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly problem: 'syntax' | 'number' };

export const INEXACT_NUMBER = 'has a number that cannot be compared exactly; use a string.';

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

function isExact(value: number, source: string | undefined): boolean {
  if (source === undefined || !Number.isFinite(value)) return false;
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return false;
  return decimalForm(source) === decimalForm(String(value));
}

export function parseObservationJson(raw: string): ObservationJson {
  let exact = true;
  const check = (_key: string, value: unknown, context?: { readonly source?: string }): unknown => {
    if (typeof value === 'number' && !isExact(value, context?.source)) exact = false;
    return value;
  };
  try {
    const value = JSON.parse(raw, check) as unknown;
    return exact ? { ok: true, value } : { ok: false, problem: 'number' };
  } catch {
    return { ok: false, problem: 'syntax' };
  }
}
