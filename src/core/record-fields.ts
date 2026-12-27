export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseText(value: string, name: string): string {
  const text = value.trim();
  if (text === '' || text.length > 500 || /\p{Cc}/u.test(text)) {
    throw new Error(`${name} must be 1 to 500 characters without control characters`);
  }
  return text;
}

export function parseStableId(value: string, name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value)) throw new Error(`${name} must be a stable ID of up to 128 characters`);
  return value;
}

export function parseUtc(value: string, name: string): string {
  const time = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) ? Date.parse(value) : Number.NaN;
  const normalized = Number.isFinite(time) ? new Date(time).toISOString() : '';
  if (normalized === '' || normalized.slice(0, 19) !== value.slice(0, 19)) {
    throw new Error(`${name} must be an ISO-8601 UTC time such as 2026-01-31T10:00:00Z`);
  }
  return normalized;
}

export function parsePrNumber(value: string, name: string): number {
  const number = /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number)) throw new Error(`${name} must be a positive integer`);
  return number;
}

export function parseSha(value: string, name: string): string {
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`${name} must be a 40-character lowercase commit SHA`);
  return value;
}

export function optional<K extends string, V>(key: K, value: string | undefined, parse: (value: string, name: string) => V, name: string): { readonly [key in K]?: V } {
  return (value === undefined ? {} : { [key]: parse(value, name) }) as { readonly [key in K]?: V };
}

export function nextId(prefix: string, items: readonly { readonly id: string }[]): string {
  return `${prefix}-${1 + Math.max(0, ...items.map(({ id }) => Number(id.slice(prefix.length + 1))))}`;
}

export function parses(value: unknown, parse: (value: string, name: string) => unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    parse(value, 'value');
    return true;
  } catch {
    return false;
  }
}

export function absentOr(value: unknown, parse: (value: string, name: string) => unknown): boolean {
  return value === undefined || parses(value, parse);
}

export function isPrNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
}
