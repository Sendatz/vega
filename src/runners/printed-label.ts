const AMBIGUOUS_ESCAPE = /(\\[bfnrtv])/;
const MAX_AMBIGUOUS = 8;
const CONTROLS: ReadonlyMap<string, string> = new Map([
  ["\\b", "\b"],
  ["\\f", "\f"],
  ["\\n", "\n"],
  ["\\r", "\r"],
  ["\\t", "\t"],
  ["\\v", "\v"],
]);

export function matchesPrintedLabel(name: string, probe: (candidate: string) => boolean, whenExhausted = true): boolean {
  const parts = name.split(AMBIGUOUS_ESCAPE);
  const count = (parts.length - 1) / 2;
  const spell = (isControl: (position: number) => boolean): string =>
    parts.map((part, index) => (index % 2 === 1 && isControl((index - 1) / 2) ? (CONTROLS.get(part) ?? part) : part)).join("");

  if (probe(name)) return true;
  if (count === 0) return false;
  if (probe(spell(() => true))) return true;
  if (count > MAX_AMBIGUOUS) return whenExhausted;

  const fullyDecoded = (1 << count) - 1;
  for (let mask = 1; mask < fullyDecoded; mask += 1) {
    if (probe(spell((position) => (mask & (1 << position)) !== 0))) return true;
  }
  return false;
}
