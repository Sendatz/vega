module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      from: { path: '^src/' },
      to: { circular: true },
    },
    {
      name: 'types-is-leaf',
      severity: 'error',
      from: { path: '^src/types\\.ts$' },
      to: { path: '^src/' },
    },
    {
      name: 'core-no-upper-layers',
      severity: 'error',
      from: {
        path: '^src/core/',
        pathNot: ['^src/core/doctor\\.ts$', '\\.test\\.ts$'],
      },
      to: { path: '^src/(runners|adapters|cli\\.ts)' },
    },
    {
      name: 'bootstrap-scanner-no-exec',
      severity: 'error',
      from: { path: '^src/core/pack-bootstrap\\.ts$' },
      to: { path: '^(?:node:)?child_process$|^src/core/git\\.ts$|^src/(?:runners|adapters)/' },
    },
    {
      name: 'runners-no-adapters-or-cli',
      severity: 'error',
      from: { path: '^src/runners/', pathNot: '\\.test\\.ts$' },
      to: { path: '^src/(adapters|cli\\.ts)' },
    },
    {
      name: 'adapters-no-runners-or-cli',
      severity: 'error',
      from: { path: '^src/adapters/', pathNot: '\\.test\\.ts$' },
      to: { path: '^src/(runners|cli\\.ts)' },
    },
    {
      name: 'no-cli-imports',
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/cli\\.test\\.ts$' },
      to: { path: '^src/cli\\.ts$' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      extensions: ['.ts', '.js', '.mjs', '.cjs'],
    },
  },
};

// ephemeral-denial-probe-w3c
