import { createHash } from 'node:crypto';
import { parseUniqueObservationJson } from './observation-json.js';
import { isFileFallbackName } from './report-file-name.js';

export interface ReproTarget {
  readonly baseSha: string;
  readonly headSha: string;
  readonly command: readonly string[];
  readonly isolated: boolean;
}

export interface ReproInputPlan extends ReproTarget {
  readonly version: 1;
  readonly implementation: { readonly path: string; readonly sha256: string };
  readonly helper: { readonly path: string; readonly sha256: string };
  readonly regression: { readonly path: string; readonly sha256: string; readonly name: string };
  readonly acceptance: { readonly path: string; readonly sha256: string; readonly name: string };
}

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PATH_LENGTH = 1024;
const MAX_COMPONENT_LENGTH = 255;
const MANIFEST_KEYS = [
  'version', 'baseSha', 'headSha', 'command', 'isolated', 'implementation', 'helper', 'regression', 'acceptance',
];
const GIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_ID = /^0+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PATH_COMPONENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const LINE_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
// Node's TAP reporter escapes control codes 8 to 13 before backslashes, so a tab and a literal \t print alike.
// UTF-8 output also turns each lone surrogate into U+FFFD, the same text as a literal replacement character.
const SHARED_TAP_SPELLING = /[\x08-\x0d\ufffd\p{Surrogate}]|\\[btnvfr]/u;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function isAmbiguousTapName(name: string): boolean {
  return SHARED_TAP_SPELLING.test(name);
}

function hold(reason: string): { readonly kind: 'hold'; readonly reason: string } {
  return { kind: 'hold', reason };
}

function parseManifest(raw: Uint8Array): unknown {
  try {
    const parsed = parseUniqueObservationJson(strictUtf8.decode(raw));
    return parsed.ok ? parsed.value : undefined;
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
    return undefined;
  }
}

function exactRecord(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  const exact = Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));
  return exact ? record : undefined;
}

function isGitId(value: unknown): value is string {
  return typeof value === 'string' && GIT_ID.test(value) && !ZERO_ID.test(value);
}

function readCommand(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: readonly unknown[] = value;
  const isArgument = (item: unknown): item is string => typeof item === 'string' && !item.includes('\0');
  return items.every(isArgument) && items[0] !== undefined && items[0] !== '' ? items : undefined;
}

function isSafeComponent(part: string): boolean {
  return part.length <= MAX_COMPONENT_LENGTH && PATH_COMPONENT.test(part) && !WINDOWS_DEVICE.test(part);
}

function isSafePath(path: string): boolean {
  return path.length <= MAX_PATH_LENGTH && path.endsWith('.mjs') && path.split('/').every(isSafeComponent);
}

function readFields(path: unknown, sha256: unknown): ReproInputPlan['helper'] | undefined {
  if (typeof path !== 'string' || !isSafePath(path)) return undefined;
  return typeof sha256 === 'string' && SHA256.test(sha256) ? { path, sha256 } : undefined;
}

function readSource(value: unknown): ReproInputPlan['helper'] | undefined {
  const record = exactRecord(value, ['path', 'sha256']);
  return record && readFields(record.path, record.sha256);
}

function readTest(value: unknown): ReproInputPlan['regression'] | undefined {
  const record = exactRecord(value, ['path', 'sha256', 'name']);
  const file = record && readFields(record.path, record.sha256);
  const name = record?.name;
  if (!file || typeof name !== 'string') return undefined;
  return name !== '' && name === name.trim() && !LINE_OR_CONTROL.test(name) ? { ...file, name } : undefined;
}

function collides(left: readonly string[], right: readonly string[]): boolean {
  for (const [depth, part] of left.entries()) {
    const other = right[depth];
    if (other === undefined || part.toLowerCase() !== other.toLowerCase()) return false;
    if (part !== other || depth === left.length - 1 || depth === right.length - 1) return true;
  }
  return false;
}

function isAmbiguous(paths: readonly string[]): boolean {
  const split = paths.map((path) => path.split('/'));
  return split.some((left, index) => split.slice(index + 1).some((right) => collides(left, right)));
}

export function planReproInputs(
  raw: Uint8Array,
  approvedSha256: string | undefined,
  target: ReproTarget,
): { readonly kind: 'ready'; readonly plan: ReproInputPlan } | { readonly kind: 'hold'; readonly reason: string } {
  if (approvedSha256 === undefined) return hold('approval-missing');
  if (raw.byteLength > MAX_MANIFEST_BYTES) return hold('manifest-too-large');
  if (createHash('sha256').update(raw).digest('hex') !== approvedSha256) return hold('approval-mismatch');

  const manifest = exactRecord(parseManifest(raw), MANIFEST_KEYS);
  if (!manifest || manifest.version !== 1 || typeof manifest.isolated !== 'boolean') return hold('manifest-malformed');

  const { baseSha, headSha, isolated } = manifest;
  if (!isGitId(baseSha) || !isGitId(headSha) || baseSha.length !== headSha.length || baseSha === headSha) {
    return hold('identity-invalid');
  }
  if (baseSha !== target.baseSha || headSha !== target.headSha) return hold('identity-mismatch');

  const command = readCommand(manifest.command);
  if (!command) return hold('command-invalid');
  if (command.length !== target.command.length || command.some((item, index) => item !== target.command[index])) {
    return hold('command-mismatch');
  }
  if (isolated !== target.isolated) return hold('isolation-mismatch');

  const implementation = readSource(manifest.implementation);
  const helper = readSource(manifest.helper);
  const regression = readTest(manifest.regression);
  const acceptance = readTest(manifest.acceptance);
  if (!implementation || !helper || !regression || !acceptance) return hold('file-invalid');
  if (isAmbiguous([implementation, helper, regression, acceptance].map((file) => file.path))) return hold('paths-ambiguous');
  const names = [regression.name, acceptance.name];
  if (regression.name === acceptance.name
    || names.some((name) => isAmbiguousTapName(name) || isFileFallbackName(name))) {
    return hold('test-names-ambiguous');
  }

  return {
    kind: 'ready',
    plan: { version: 1, baseSha, headSha, command, isolated, implementation, helper, regression, acceptance },
  };
}
