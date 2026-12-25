import ts from 'typescript';

export type ArchitectureProposalKind = 'unreferenced-export' | 'duplicate-function' | 'invalid-state-candidate' | 'unresolved-import';

export interface ArchitectureProposal {
  readonly kind: ArchitectureProposalKind;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly suggestion: string;
  readonly relatedLocations?: readonly string[];
}

const stateVocabulary = new Set([
  'loading', 'loaded', 'pending', 'success', 'succeeded', 'error', 'failed', 'failure', 'done', 'complete', 'completed',
  'idle', 'ready', 'open', 'closed', 'enabled', 'disabled', 'active', 'inactive', 'visible', 'hidden', 'valid', 'invalid',
]);

function normalizedStateName(name: string): string {
  return name.replace(/^(?:is|has|was|should|can)(?=[A-Z_])/, '').replace(/[_-]/g, '').toLowerCase();
}

function isBooleanType(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return false;
  if (type.kind === ts.SyntaxKind.BooleanKeyword) return true;
  return ts.isLiteralTypeNode(type)
    && (type.literal.kind === ts.SyntaxKind.TrueKeyword || type.literal.kind === ts.SyntaxKind.FalseKeyword);
}

function memberName(member: ts.TypeElement | ts.ClassElement): string | undefined {
  const name = member.name;
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : undefined;
}

function stateProposal(
  file: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  label: string,
  members: readonly (ts.TypeElement | ts.ClassElement)[],
): ArchitectureProposal | undefined {
  const flags = members.flatMap((member) => {
    const name = memberName(member);
    const type = ts.isPropertySignature(member) || ts.isPropertyDeclaration(member) ? member.type : undefined;
    return name !== undefined && isBooleanType(type) && stateVocabulary.has(normalizedStateName(name)) ? [name] : [];
  });
  if (new Set(flags.map(normalizedStateName)).size < 2) return undefined;
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return {
    kind: 'invalid-state-candidate',
    file,
    line: line + 1,
    column: character + 1,
    message: `${label} declares lifecycle booleans (${flags.join(', ')}) whose combinations can be contradictory.`,
    suggestion: `Replace the booleans with one discriminated union, for example a "status" field with one literal per state.`,
  };
}

export function stateCandidate(file: string, sourceFile: ts.SourceFile, node: ts.Node): ArchitectureProposal | undefined {
  if (ts.isInterfaceDeclaration(node)) {
    return stateProposal(file, sourceFile, node, `Interface ${node.name.text}`, node.members);
  }
  if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
    return stateProposal(file, sourceFile, node, `Type ${node.name.text}`, node.type.members);
  }
  if (ts.isClassDeclaration(node)) {
    return stateProposal(file, sourceFile, node, `Class ${node.name?.text ?? '(anonymous)'}`, node.members);
  }
  return undefined;
}
