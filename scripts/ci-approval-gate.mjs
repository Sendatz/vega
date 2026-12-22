import { appendFileSync, realpathSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { approvalVariable, evaluateIndependentApproval, independentApprovalError, parseRootOption } from './ci-executable-config.mjs';

function parseGateArgs(argv) {
  const positional = [];
  let reportPath;
  let outputPath;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--report' || arg === '--output') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) throw new Error(`${arg} requires a value`);
      if (arg === '--report') reportPath = value;
      if (arg === '--output') outputPath = value;
      index += 1;
    } else {
      positional.push(arg);
    }
  }
  return { root: parseRootOption(positional), reportPath, outputPath };
}

function writeReport(path, result) {
  if (path !== undefined) writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
}

function writeOutput(path, result) {
  if (path !== undefined) appendFileSync(path, `digest=${result.configHash}\ndecision=${result.decision === 'not-needed' ? 'not-required' : result.decision}\n`);
}

export function runCiApprovalGate({ argv = [], env = process.env } = {}) {
  try {
    const args = parseGateArgs(argv);
    const result = evaluateIndependentApproval(args.root, env[approvalVariable]);
    writeReport(args.reportPath, result);
    if (result.decision === 'approved' || result.decision === 'not-needed') {
      writeOutput(args.outputPath, result);
      const detail = result.decision === 'approved' ? `approved digest ${result.configHash}` : 'no executable configuration';
      return { status: 0, stdout: `ci-approval-gate pass (${detail})\n`, stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `ci-approval-gate fail: ${independentApprovalError(result)}\n` };
  } catch (error) {
    return {
      status: 1,
      stdout: '',
      stderr: `ci-approval-gate fail: ${error instanceof Error ? error.message : String(error)}\n`,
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
  const res = runCiApprovalGate({ argv: process.argv.slice(2), env: process.env });
  if (res.stdout !== '') process.stdout.write(res.stdout);
  if (res.stderr !== '') process.stderr.write(res.stderr);
  if (res.status !== 0) process.exit(res.status);
}
