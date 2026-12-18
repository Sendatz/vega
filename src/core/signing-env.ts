import { AsyncLocalStorage } from 'node:async_hooks';

const ambientEnvironment = new AsyncLocalStorage<NodeJS.ProcessEnv>();

export function ambientEnv(): NodeJS.ProcessEnv {
  return ambientEnvironment.getStore() ?? process.env;
}

export function withAmbientEnv<T>(env: NodeJS.ProcessEnv, run: () => T): T {
  return ambientEnvironment.run(env, run);
}

const receiptSigningKeys = new Set([
  'SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY',
  'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON',
]);

export function withoutReceiptSigningKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !receiptSigningKeys.has(process.platform === 'win32' ? key.toUpperCase() : key)));
}
