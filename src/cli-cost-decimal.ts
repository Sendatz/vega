function withoutFractionalZeros(value: string): string {
  const point = value.indexOf('.');
  if (point < 0) return value;

  let end = value.length;
  while (value[end - 1] === '0') end--;
  return value.slice(0, end === point + 1 ? point : end);
}

function shortestPlainDecimal(number: number): string {
  const [digits = '', negativeExponent] = String(number).split('e-');
  if (negativeExponent === undefined) return digits;
  return `0.${'0'.repeat(Number(negativeExponent) - 1)}${digits.replace('.', '')}`;
}

export function parseCostUsd(value: string): number {
  const number = Number(value);
  if (!/^\d+(\.\d+)?$/.test(value) || number > Number.MAX_SAFE_INTEGER
    || shortestPlainDecimal(number) !== withoutFractionalZeros(value)) {
    throw new Error('--cost-usd must be a plain nonnegative decimal within range');
  }
  return number;
}
