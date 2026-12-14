interface DirectNodeSpec {
  readonly executable: string;
  readonly args: readonly [string, string, string, string];
}

const nodeOverrides = ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'NODE_REPL_EXTERNAL_MODULE', 'NODE_CHANNEL_FD'];
const specCommand = /^'([^']+)' '--test' '--test-reporter=spec' '([^']+)' '([^']+)'$/;
const scriptName = /^\w[\w.-]*\.[cm]?js$/;
const multilineName = /^\w[\w. ()#✔-]*(?:\n[\w. ()#✔-]+)+$/;

export function directNodeSpec(command: string, env: NodeJS.ProcessEnv): DirectNodeSpec | undefined {
  if (process.platform === 'win32' || nodeOverrides.some((key) => env[key] !== undefined)) return undefined;
  const [, executable, first, second] = specCommand.exec(command) ?? [];
  if (executable !== process.execPath || first === undefined || second === undefined) return undefined;
  if (Buffer.byteLength(first) > 255 || Buffer.byteLength(second) > 255) return undefined;
  const [multiline, script] = first.includes('\n') ? [first, second] : [second, first];
  if (!scriptName.test(script) || !multilineName.test(multiline)) return undefined;
  return { executable, args: ['--test', '--test-reporter=spec', first, second] };
}
