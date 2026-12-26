import type { DependencyFindingIdentity } from './dependency-policy-contract';

export type DiagnosticSeverity = 'error' | 'warning';

export interface DiagnosticFile {
  readonly path: string;
  /** The tool that wrote the file, from a record it left. */
  readonly writtenBy?: string;
  /** The tool that usually writes this file, when nothing proves it did. */
  readonly probablyWrittenBy?: string;
}

export interface Diagnostic {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly message: string;
  readonly path?: string;
  /** Every file involved, for findings that are about more than one. */
  readonly files?: readonly DiagnosticFile[];
  /** What the finding is about, such as a missing tag's family or a topic. */
  readonly subject?: string;
  readonly identity?: DependencyFindingIdentity;
}

export function formatDiagnostic(diagnostic: Diagnostic): string {
  const location = diagnostic.path ? `${diagnostic.path}: ` : '';
  return `${diagnostic.severity.toUpperCase()} ${diagnostic.code} ${location}${diagnostic.message}`;
}

export function hasErrors(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error');
}
