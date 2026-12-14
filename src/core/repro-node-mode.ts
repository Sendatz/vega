import { allowedNodeEnvironmentFlags } from 'node:process';

// Node exposes switch pairs but no arity metadata for unpaired CLI flags, aliases or V8 flags.
const bareOptions = new Set([
  '--abort-on-uncaught-exception', '--build-snapshot', '--completion-bash',
  '--disallow-code-generation-from-strings', '--enable-etw-stack-walking',
  '--enable-network-family-autoselection', '--no-network-family-autoselection',
  '--experimental-abortcontroller', '--experimental-default-config-file', '--experimental-fetch',
  '--experimental-global-customevent', '--experimental-global-webcrypto',
  '--experimental-inspector-network-resource', '--experimental-json-modules', '--experimental-modules',
  '--experimental-network-inspection', '--experimental-permission', '--experimental-report',
  '--experimental-storage-inspection', '--experimental-strip-types', '--experimental-test-coverage',
  '--experimental-test-module-mocks', '--experimental-top-level-await',
  '--experimental-wasi-unstable-preview1', '--experimental-wasm-modules', '--experimental-worker-inspection',
  '--expose-gc', '--help', '-h', '--huge-max-old-generation-size', '--interactive', '-i',
  '--interpreted-frames-native-stack', '--jitless', '--napi-modules', '--node-memory-debug',
  '--perf-basic-prof', '--perf-basic-prof-only-functions', '--perf-prof', '--perf-prof-unwinding-info',
  '--prof', '--prof-process', '--test', '--test-force-exit', '--test-update-snapshots',
  '--trace-events-enabled', '--trace-gc', '--no-trace-gc', '--v8-options', '--version', '-v',
]);

for (const option of allowedNodeEnvironmentFlags) {
  if (!option.startsWith('--no-')) continue;
  const positive = '--' + option.slice(5);
  if (!allowedNodeEnvironmentFlags.has(positive)) continue;
  bareOptions.add(positive);
  bareOptions.add(option);
}

export function nodeReproMode(args: readonly string[]): 'syntax' | 'test' | 'script' {
  let mode: 'script' | 'test' = 'script';
  for (const [index, arg] of args.entries()) {
    if (arg === '-c' || arg === '--check') return 'syntax';
    if (arg === '--test') mode = 'test';
    if (/^(?:--|-e|-p|--eval|--print)$/.test(arg) || /^--(?:eval|print)=/.test(arg)) break;
    if (arg.startsWith('-') || !/\.[cm]?[jt]sx?$/.test(arg)) continue;
    const previous = args[index - 1];
    if (!previous?.startsWith('-') || previous.includes('=')) break;
    const option = previous.startsWith('--') ? previous.replaceAll('_', '-') : previous;
    if (bareOptions.has(option)) break;
  }
  return mode;
}
