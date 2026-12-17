import { readFile } from 'node:fs/promises';

export async function readObservationFile(path: string): Promise<string> {
  const bytes = await readFile(path);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('Invalid observation file');
  }
}
