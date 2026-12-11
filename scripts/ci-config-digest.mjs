import { executableConfigInputs, parseRootOption } from './ci-executable-config.mjs';

try {
  const root = parseRootOption(process.argv.slice(2));
  const inputs = executableConfigInputs(root);
  process.stdout.write(`${JSON.stringify(inputs)}\n`);
} catch (error) {
  process.stderr.write(`ci-config-digest fail: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
