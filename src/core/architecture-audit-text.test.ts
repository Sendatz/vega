import assert from 'node:assert/strict';
import test from 'node:test';
import type { ArchitectureAuditResult } from './architecture-comparison.js';
import type { ArchitectureFinding } from './architecture-ratchet.js';
import { formatArchitectureAuditText } from './architecture-audit-text.js';

const empty: ArchitectureAuditResult = {
  status: 'pass', baseSha: 'b'.repeat(40), headSha: 'h'.repeat(40), findings: [], blocking: [],
  modules: [], proposals: [], migrationPreview: [], sourceFiles: 0,
};
const edge: ArchitectureFinding = {
  ruleId: 'architecture/forbidden-edge', file: 'src/ui/a.ts', line: 3, column: 7,
  message: 'ui must not import db', fixHint: 'Call the service instead', introduced: true,
};
const retired: ArchitectureFinding = {
  ruleId: 'architecture/retired-import', file: 'src/old.ts', line: 1, column: 1,
  message: 'legacy is retired', fixHint: 'Import next', introduced: false,
};

const rows: readonly (readonly [string, ArchitectureAuditResult, string])[] = [
  ['A1 empty passing report', empty,
    'Architecture audit: pass (0 blocking, 0 grandfathered)\nModules:\nFindings:\nProposals (advisory):'],
  ['A2 module without dependencies', { ...empty, modules: [{ id: 'core', root: 'src/core', files: 3, exports: 9, dependsOn: [] }] },
    'Architecture audit: pass (0 blocking, 0 grandfathered)\nModules:\n  core (src/core): 3 files, depends on none\nFindings:\nProposals (advisory):'],
  ['A3 module with two dependencies', { ...empty, modules: [{ id: 'ui', root: 'src/ui', files: 1, exports: 0, dependsOn: ['core', 'db'] }] },
    'Architecture audit: pass (0 blocking, 0 grandfathered)\nModules:\n  ui (src/ui): 1 files, depends on core, db\nFindings:\nProposals (advisory):'],
  ['A4 one blocking finding on a failing report', { ...empty, status: 'fail', findings: [edge], blocking: [edge] },
    'Architecture audit: fail (1 blocking, 0 grandfathered)\nModules:\nFindings:\n  blocking architecture/forbidden-edge src/ui/a.ts:3:7\n    ui must not import db\n    Fix: Call the service instead\nProposals (advisory):'],
  ['A5 one grandfathered finding', { ...empty, findings: [retired] },
    'Architecture audit: pass (0 blocking, 1 grandfathered)\nModules:\nFindings:\n  grandfathered architecture/retired-import src/old.ts:1:1\n    legacy is retired\n    Fix: Import next\nProposals (advisory):'],
  ['A6 counts come from the blocking array, findings keep input order', { ...empty, status: 'fail', findings: [retired, edge, retired], blocking: [edge] },
    'Architecture audit: fail (1 blocking, 2 grandfathered)\nModules:\nFindings:\n  grandfathered architecture/retired-import src/old.ts:1:1\n    legacy is retired\n    Fix: Import next\n  blocking architecture/forbidden-edge src/ui/a.ts:3:7\n    ui must not import db\n    Fix: Call the service instead\n  grandfathered architecture/retired-import src/old.ts:1:1\n    legacy is retired\n    Fix: Import next\nProposals (advisory):'],
  ['A9 counts use the arrays even when they disagree with the flags', { ...empty, status: 'fail', findings: [edge, edge], blocking: [edge] },
    'Architecture audit: fail (1 blocking, 1 grandfathered)\nModules:\nFindings:\n  blocking architecture/forbidden-edge src/ui/a.ts:3:7\n    ui must not import db\n    Fix: Call the service instead\n  blocking architecture/forbidden-edge src/ui/a.ts:3:7\n    ui must not import db\n    Fix: Call the service instead\nProposals (advisory):'],
  ['A7 one proposal without related locations shown', { ...empty, proposals: [{ kind: 'unreferenced-export', file: 'src/b.ts', line: 2, column: 14, message: 'x is unused', suggestion: 'Remove x', relatedLocations: ['src/c.ts:1:1'] }] },
    'Architecture audit: pass (0 blocking, 0 grandfathered)\nModules:\nFindings:\nProposals (advisory):\n  unreferenced-export src/b.ts:2:14\n    x is unused\n    Suggestion: Remove x'],
  ['A8 migration preview and source count are not printed', { ...empty, sourceFiles: 12, migrationPreview: [{ file: 'src/a.ts', line: 1, column: 1, start: 0, end: 1, oldText: 'a', newText: 'b' }] },
    'Architecture audit: pass (0 blocking, 0 grandfathered)\nModules:\nFindings:\nProposals (advisory):'],
  ['A10 modules keep input order', { ...empty, modules: [
    { id: 'z', root: 'src/z', files: 1, exports: 0, dependsOn: [] },
    { id: 'a', root: 'src/a', files: 1, exports: 0, dependsOn: [] },
  ] },
    'Architecture audit: pass (0 blocking, 0 grandfathered)\nModules:\n  z (src/z): 1 files, depends on none\n  a (src/a): 1 files, depends on none\nFindings:\nProposals (advisory):'],
  ['A11 dependencies keep input order', { ...empty, modules: [{ id: 'm', root: 'src/m', files: 2, exports: 0, dependsOn: ['c', 'a', 'b'] }] },
    'Architecture audit: pass (0 blocking, 0 grandfathered)\nModules:\n  m (src/m): 2 files, depends on c, a, b\nFindings:\nProposals (advisory):'],
  ['A12 proposals keep input order', { ...empty, proposals: [
    { kind: 'unreferenced-export', file: 'y.ts', line: 1, column: 1, message: 'y is unused', suggestion: 'Remove y', relatedLocations: [] },
    { kind: 'unreferenced-export', file: 'b.ts', line: 2, column: 3, message: 'b is unused', suggestion: 'Remove b', relatedLocations: [] },
  ] },
    'Architecture audit: pass (0 blocking, 0 grandfathered)\nModules:\nFindings:\nProposals (advisory):\n  unreferenced-export y.ts:1:1\n    y is unused\n    Suggestion: Remove y\n  unreferenced-export b.ts:2:3\n    b is unused\n    Suggestion: Remove b'],
];

for (const [name, report, expected] of rows) {
  test(name, () => {
    assert.equal(formatArchitectureAuditText(report), expected);
  });
}
