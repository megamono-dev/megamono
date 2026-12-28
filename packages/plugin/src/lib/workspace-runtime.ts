import { logger, updateJson, type Tree } from '@nx/devkit';
import { readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  cappedRangeFix,
  nodePinFix,
  readNodeDeclarations,
  runtimePolicyIssue,
  type RuntimeFinding,
  type RuntimePolicy,
} from './runtime-policy';
import { installedNxVersion } from './nx-cache/location';
import { leaveLinked, linkOnPath } from './workspace-links';

/** The policy this plugin version ships. Nothing fetches it at run time. */
export const RUNTIME_POLICY: RuntimePolicy = (
  JSON.parse(
    readFileSync(join(__dirname, '../../compatibility.json'), 'utf8'),
  ) as { runtimePolicy: RuntimePolicy }
).runtimePolicy;

/**
 * The installed Nx. Doctor and tidy say this, and `megamono:check` doesn't: its
 * readers can't fix it in the change they're working on.
 */
export function installedNxFindings(workspaceRoot: string): RuntimeFinding[] {
  const nx = installedNxVersion(workspaceRoot);
  return nx ? runtimePolicyIssue({ nx }, RUNTIME_POLICY) : [];
}

/** The running Node, and every Node version that's declared. */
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

/**
 * Apply the two safe fixes from spec 0030: drop the upper bound that an earlier
 * Megamono put on `engines.node`, and move an insecure pin to the first secure
 * version of the same line. A range the owner chose stays, and so does a pin
 * that needs another line: the message says what to change.
 */
export function updateNodeDeclarations(tree: Tree): void {
  const { range } = treeNodeDeclarations(tree);
  const capped = range === undefined ? undefined : cappedRangeFix(range);
  if (capped?.writtenByMegamono && !leaveLinked(tree, 'package.json')) {
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      engines: { ...manifest.engines, node: capped.to },
    }));
    logger.info(
      `package.json: engines.node is ${capped.to} instead of ${capped.from}.`,
    );
  }
  const { pins } = treeNodeDeclarations(tree);
  const findings = runtimePolicyIssue(
    { declarations: treeNodeDeclarations(tree) },
    RUNTIME_POLICY,
  ).filter(({ code }) => code === 'node-pin-insecure');
  for (const { path, value } of pins) {
    const fix = nodePinFix(value, RUNTIME_POLICY);
    if (!fix) continue;
    const finding = findings.find(
      (candidate) =>
        candidate.path === path &&
        candidate.message.includes(value.replace(/^[=v]+/, '')),
    );
    // engines.node can rule the version out, and then it has to change first.
    if (fix.sameLine && finding?.safeVersion === fix.to) {
      if (isLinkToPin(tree, path, pins) || leaveLinked(tree, path)) continue;
      writeNodePin(tree, path, value, fix.to);
      logger.info(`${path}: Node ${fix.to} instead of ${value}.`);
    } else if (finding) logger.warn(finding.message);
  }
}

/** One version file is often a link to another, which gets the new version. */
function isLinkToPin(
  tree: Tree,
  path: string,
  pins: readonly { readonly path: string }[],
): boolean {
  if (linkOnPath(tree.root, path) === undefined) return false;
  const target = relative(
    realpathSync(tree.root),
    realpathSync(join(tree.root, path)),
  );
  return (
    linkOnPath(tree.root, target) === undefined &&
    pins.some((pin) => pin.path === target)
  );
}

function writeNodePin(tree: Tree, path: string, from: string, to: string) {
  if (path === 'package.json') {
    updateJson(tree, path, (manifest) => {
      for (const field of ['engines', 'volta'])
        if (manifest[field]?.node === from) manifest[field].node = to;
      return manifest;
    });
    return;
  }
  // `.tool-versions` and mise.toml name other tools too.
  const named = path === '.tool-versions' || path === 'mise.toml';
  let done = false;
  const lines = (tree.read(path, 'utf8') ?? '').split('\n').map((line) => {
    const text = line.replace(/#.*/, '');
    if (done || !text.includes(from)) return line;
    if (named && !/node|version/.test(text)) return line;
    done = true;
    return line.replace(from, to);
  });
  tree.write(path, lines.join('\n'));
}
