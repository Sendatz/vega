import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { stateCandidate, type ArchitectureProposal } from './architecture-state.js';

const suggestion = 'Replace the booleans with one discriminated union, for example a "status" field with one literal per state.';

function proposalsOf(text: string): ArchitectureProposal[] {
  const sourceFile = ts.createSourceFile('sample.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: ArchitectureProposal[] = [];
  const visit = (node: ts.Node): void => {
    const proposal = stateCandidate('src/sample.ts', sourceFile, node);
    if (proposal !== undefined) found.push(proposal);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function proposal(line: number, column: number, label: string, flags: string): ArchitectureProposal {
  return {
    kind: 'invalid-state-candidate',
    file: 'src/sample.ts',
    line,
    column,
    message: `${label} declares lifecycle booleans (${flags}) whose combinations can be contradictory.`,
    suggestion,
  };
}

test('interface proposal has 1-based coordinates and keeps declaration order', () => {
  const text = 'const before = 1;\n  export interface Job {\n    success: boolean;\n    id: string;\n    loading: boolean;\n    error: boolean;\n  }\n';
  assert.deepEqual(proposalsOf(text), [proposal(2, 3, 'Interface Job', 'success, loading, error')]);
});

test('type literal alias accepts literal booleans and optional fields', () => {
  assert.deepEqual(proposalsOf('type Panel = { open?: true; closed: false; hidden?: boolean };'), [
    proposal(1, 1, 'Type Panel', 'open, closed, hidden'),
  ]);
});

test('named and anonymous classes are reported', () => {
  assert.deepEqual(proposalsOf('class Loader {\n  loading = false;\n  ready: boolean = false;\n  failed?: boolean;\n}'), [
    proposal(1, 1, 'Class Loader', 'ready, failed'),
  ]);
  assert.deepEqual(proposalsOf('export default class {\n  idle: boolean;\n  done: boolean;\n}'), [
    proposal(1, 1, 'Class (anonymous)', 'idle, done'),
  ]);
});

test('prefixes, separators, quoted names and case are normalized for matching only', () => {
  assert.deepEqual(proposalsOf("interface Flags { isLoading: boolean; has_error: boolean; was_Completed: boolean; 'in-Valid': boolean }"), [
    proposal(1, 1, 'Interface Flags', 'isLoading, has_error, was_Completed, in-Valid'),
  ]);
  assert.deepEqual(proposalsOf('interface Flags { shouldVisible: boolean; canEnabled: boolean }'), [
    proposal(1, 1, 'Interface Flags', 'shouldVisible, canEnabled'),
  ]);
});

test('declarations without two distinct boolean lifecycle states yield nothing', () => {
  const quiet = [
    'interface Single { loading: boolean; id: string }',
    'interface Variants { loading: boolean; isLoading: boolean; is_loading: boolean }',
    'interface Strings { loading: string; error: Error; done: boolean | undefined }',
    'class Inferred { loading = false; error = false }',
    'interface Methods { loading(): boolean; error(): boolean }',
    'class MethodsOnly { loading(): boolean { return true; } get error(): boolean { return false; } }',
    'interface Unrelated { verbose: boolean; dryRun: boolean; isAdmin: boolean }',
    'type Union = { loading: boolean; error: boolean } | { done: boolean };',
    'type Wrapped = Readonly<{ loading: boolean; error: boolean }>;',
    'const value: { loading: boolean; error: boolean } = { loading: true, error: false };',
  ];
  for (const text of quiet) assert.deepEqual(proposalsOf(text), [], text);
});
