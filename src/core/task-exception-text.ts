import type { ExceptionReceipt, ExceptionTarget } from '../types.js';
import { exceptionTargetId } from './task-exception-target.js';

const UNSAFE_CHARACTER = /[,\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function unicodeEscape(character: string): string {
  return character.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
}

function escaped(value: string): string {
  return JSON.stringify(value).slice(1, -1).replace(UNSAFE_CHARACTER, unicodeEscape);
}

function location({ file, line, column }: ExceptionTarget): string {
  return `${escaped(file)}:${line}:${column}`;
}

export function exceptionFindingText(target: ExceptionTarget): string {
  return `${escaped(target.taskId)}: ${location(target)} violates ${escaped(target.ruleId)}. `
    + `Prefer fixing the finding over requesting an exception. Exception target ${exceptionTargetId(target)}.`;
}

export function exceptionSummary(receipt: ExceptionReceipt): string {
  const { target, signedBy, signedAt, expiresAt, reason, proof, digest } = receipt;
  return [
    `policy:exception ${location(target)}`,
    `rule ${escaped(target.ruleId)}`,
    `signedBy "${escaped(signedBy)}"`,
    `signedAt ${escaped(signedAt)}`,
    `expiresAt ${escaped(expiresAt)}`,
    `reason "${escaped(reason)}"`,
    `proof "${escaped(proof)}"`,
    `target ${exceptionTargetId(target)}`,
    `digest ${escaped(digest)}`,
  ].join('; ');
}

export function hasExceptionSummary(summary: string, receipt: ExceptionReceipt): boolean {
  return summary.split(', ').includes(exceptionSummary(receipt));
}
