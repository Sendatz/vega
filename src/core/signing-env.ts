import { AsyncLocalStorage } from 'node:async_hooks';
import { delimiter, join } from 'node:path';
import { isAbsentFromSystemPathDir } from './path-lookup.js';

const ambientEnvironment = new AsyncLocalStorage<NodeJS.ProcessEnv>();

export function ambientEnv(): NodeJS.ProcessEnv {
  return ambientEnvironment.getStore() ?? process.env;
}

export function withAmbientEnv<T>(env: NodeJS.ProcessEnv, run: () => T): T {
  return ambientEnvironment.run(env, run);
}

export function pathCandidates(rawPath: string, name: string): readonly string[] {
  if (process.platform !== 'win32') return rawPath.split(delimiter).filter(Boolean).map((dir) => join(dir, name));
  return rawPath.split(';').flatMap((part) => (part.startsWith('/') ? part.split(':') : part)).filter(Boolean).flatMap((dir) => ['.exe', '.cmd', '.bat', '']
    .filter((ext) => !isAbsentFromSystemPathDir(dir, name + ext)).map((ext) => `${dir}/${name}${ext}`));
}

const receiptSigningKeys = new Set([
  'SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY',
  'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON',
]);

export function withoutReceiptSigningKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !receiptSigningKeys.has(process.platform === 'win32' ? key.toUpperCase() : key)));
}
