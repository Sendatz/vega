export const multiline = 'batch (12ms)\nlast (7ms)\n✔ batch (12ms)\nlast';

export const script = 'check.cjs';

export const prefix = `'${process.execPath}' '--test' '--test-reporter=spec'`;

export function command(first = multiline, second = script): string {
  return `${prefix} '${first}' '${second}'`;
}
