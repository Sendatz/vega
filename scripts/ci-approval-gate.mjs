import { appendFileSync, writeFileSync } from 'node:fs';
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

try {
  const args = parseGateArgs(process.argv.slice(2));
  const result = evaluateIndependentApproval(args.root, process.env[approvalVariable]);
  writeReport(args.reportPath, result);
  if (result.decision === 'approved' || result.decision === 'not-needed') {
    writeOutput(args.outputPath, result);
    const detail = result.decision === 'approved' ? `approved digest ${result.configHash}` : 'no executable configuration';
    process.stdout.write(`ci-approval-gate pass (${detail})\n`);
  } else {
    process.stderr.write(`ci-approval-gate fail: ${independentApprovalError(result)}\n`);
    process.exit(1);
  }
} catch (error) {
  process.stderr.write(`ci-approval-gate fail: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
