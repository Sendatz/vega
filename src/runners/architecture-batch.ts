export function decodeArchitectureBatch(
  blobs: readonly { readonly path: string; readonly object: string }[],
  output: Buffer,
): Map<string, string> {
  const sources = new Map<string, string>();
  let offset = 0;
  for (const blob of blobs) {
    const newline = output.indexOf(0x0a, offset);
    const [object, type, size, ...rest] = output.subarray(offset, newline).toString('utf8').split(' ');
    const length = Number(size);
    const start = newline + 1;
    const end = start + length;
    if (
      newline < 0 || object !== blob.object || type !== 'blob' || rest.length > 0 ||
      !/^(?:0|[1-9]\d*)$/.test(size ?? '') || !Number.isSafeInteger(length) || output[end] !== 0x0a
    ) {
      throw new Error(`Invalid git cat-file batch record for ${blob.path} (${blob.object})`);
    }
    sources.set(blob.path, output.toString('utf8', start, end));
    offset = end + 1;
  }
  if (offset !== output.length) throw new Error('Unexpected bytes after git cat-file batch');
  return sources;
}
