import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type ts from 'typescript';

type TypeScriptCompiler = typeof ts;
const requireTs = createRequire(import.meta.url);
let cachedTs: TypeScriptCompiler | undefined;
function loadTypeScript(): TypeScriptCompiler {
  if (cachedTs === undefined) {
    const loaded: TypeScriptCompiler = requireTs('typescript');
    cachedTs = loaded;
  }
  return cachedTs;
}

const STRICT_FLAGS = [
  'strict',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitReturns',
  'noFallthroughCasesInSwitch',
] as const;

export interface TsconfigAuditResult {
  readonly configFound: boolean;
  readonly configPath?: string;
  readonly enabledFlags: readonly string[];
  readonly missingFlags: readonly string[];
  readonly score: number;
  readonly recommendations: readonly string[];
}

function effectiveOptions(configPath: string): ts.CompilerOptions {
  const tsCompiler = loadTypeScript();
  const parsed = tsCompiler.getParsedCommandLineOfConfigFile(configPath, undefined, {
    ...tsCompiler.sys,
    readDirectory: () => [],
    onUnRecoverableConfigFileDiagnostic: () => {},
  });
  return parsed?.options ?? {};
}

export function auditTsconfigStrictness(worktreeRoot: string): TsconfigAuditResult {
  const configPath = join(worktreeRoot, 'tsconfig.json');
  if (!existsSync(configPath)) {
    return {
      configFound: false,
      enabledFlags: [],
      missingFlags: [...STRICT_FLAGS],
      score: 0,
      recommendations: ['Add a strict tsconfig.json at the repository root.'],
    };
  }
  const options = effectiveOptions(configPath);
  const enabledFlags = STRICT_FLAGS.filter((flag) => options[flag] === true);
  const missingFlags = STRICT_FLAGS.filter((flag) => options[flag] !== true);
  return {
    configFound: true,
    configPath,
    enabledFlags,
    missingFlags,
    score: Math.round((enabledFlags.length / STRICT_FLAGS.length) * 100),
    recommendations: missingFlags.map((flag) =>
      `Enable "${flag}" in tsconfig.json; Vega's built-in tsc check runs in diff-files mode, so it is enforced on touched files.`),
  };
}
