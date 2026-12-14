import { parseObservationJson } from './observation-json.js';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function parseObservedBytes(bytes: Uint8Array): ReturnType<typeof parseObservationJson> {
  let text: string;
  try {
    text = strictUtf8.decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { ok: false, problem: 'syntax' };
  }
  return parseObservationJson(text);
}
