export function isFileFallbackName(name: string): boolean {
  return /\.(?:cjs|mjs|js|cts|mts|ts|jsx|tsx)$/i.test(name.trim());
}
