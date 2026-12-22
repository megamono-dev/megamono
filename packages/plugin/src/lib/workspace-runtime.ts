import type { Tree } from '@nx/devkit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readNodeDeclarations,
  runtimePolicyIssue,
  type RuntimeFinding,
  type RuntimePolicy,
} from './runtime-policy';

/** The policy this plugin version ships. Nothing fetches it at run time. */
export const RUNTIME_POLICY: RuntimePolicy = (
  JSON.parse(
    readFileSync(join(__dirname, '../../compatibility.json'), 'utf8'),
  ) as { runtimePolicy: RuntimePolicy }
).runtimePolicy;

/** The running Node and every Node version the repository declares. */
export function workspaceRuntimeFindings(
  workspaceRoot: string,
  options: { readonly ci?: boolean } = {},
): RuntimeFinding[] {
  return runtimePolicyIssue(
    {
      node: process.version,
      declarations: readNodeDeclarations((path) => {
        try {
          return readFileSync(join(workspaceRoot, path), 'utf8');
        } catch {
          return undefined;
        }
      }),
      ci: options.ci,
    },
    RUNTIME_POLICY,
  );
}

export function treeNodeDeclarations(tree: Tree) {
  return readNodeDeclarations((path) => tree.read(path, 'utf8') ?? undefined);
}
