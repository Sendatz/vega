import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { executableConfigInputs, parseRootOption } from './ci-executable-config.mjs';

export function runCiConfigDigest({ argv = [] } = {}) {
  try {
    const root = parseRootOption(argv);
    const inputs = executableConfigInputs(root);
    return { status: 0, stdout: `${JSON.stringify(inputs)}\n`, stderr: '' };
  } catch (error) {
    return {
      status: 1,
      stdout: '',
      stderr: `ci-config-digest fail: ${error instanceof Error ? error.message : String(error)}\n`,
    };
  }
}

const invokedDirectly = process.argv[1] !== undefined && (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  const res = runCiConfigDigest({ argv: process.argv.slice(2) });
  if (res.stdout !== '') process.stdout.write(res.stdout);
  if (res.stderr !== '') process.stderr.write(res.stderr);
  if (res.status !== 0) process.exit(res.status);
}
