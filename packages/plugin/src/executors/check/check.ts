import { writeFileSync } from 'node:fs';
import { logger, type ExecutorContext, type PromiseExecutor } from '@nx/devkit';
import { AGENTS_FINDINGS, staleAgentsParts } from '../../lib/agents/freshness';
import { cargoCacheFindings } from '../../lib/cargo-cache-check';
import { readMegamonoConfig, type MegamonoConfig } from '../../lib/config';
import {
  adoptedStructuralRules,
  checkAdoptionRatchets,
} from '../../lib/adoption-ratchets';
import {
  evaluateIdentityBaseline,
  type IdentityBaselineResult,
} from '../../lib/identity-baseline';
import {
  formatDiagnostic,
  hasErrors,
  type Diagnostic,
} from '../../lib/diagnostics';
import { validateRepositoryDocs } from '../../lib/docs';
import {
  analyzeWorkspaceStructure,
  type StructuralAnalysis,
} from '../../lib/structural-check';
import {
  checkProjectPreflights,
  executableIsAvailable,
} from '../../lib/project-preflight';
import { inspectWorkspaceDependencies } from '../../lib/workspace-dependency-health';
import { findGeminiContext } from '../../lib/agent-discovery';
import { validateInstalledSkills } from '../../lib/managed-skills';
import { validateManagedArtifactRegistry } from '../../lib/managed-artifacts';
import { validatePackageSources } from '../../lib/package-sources';
import type { RuntimeFinding } from '../../lib/runtime-policy';
import { workspaceRuntimeFindings } from '../../lib/workspace-runtime';
import type { CheckExecutorSchema } from './schema';

export interface CheckFindings {
  readonly config: MegamonoConfig;
  /** What the check reports, after the reviewed baseline and allowances. */
  readonly diagnostics: readonly Diagnostic[];
  readonly rawDiagnostics: readonly Diagnostic[];
  /** Worth telling people, but not a problem. */
  readonly information: readonly RuntimeFinding[];
  readonly structure: StructuralAnalysis;
  readonly baseline: IdentityBaselineResult;
}

/** Everything `megamono:check` finds. `megamono tidy` plans from the same list. */
export async function collectCheckFindings(
  options: CheckExecutorSchema,
  context: Pick<ExecutorContext, 'root' | 'projectGraph'>,
): Promise<CheckFindings> {
  const config = await readMegamonoConfig(
    context.root,
    options.config ?? 'megamono.json',
  );
  const diagnostics: Diagnostic[] = [];
  const rawDiagnostics: Diagnostic[] = [];
  const add = (findings: readonly Diagnostic[]) => {
    diagnostics.push(...findings);
    rawDiagnostics.push(...findings);
  };
  const acceptedDecisions = new Set<string>();
  const adoptedModules = new Set(config.adoption.modules);
  const packageSourceProfile =
    options.profile ??
    (options.ci || process.env.CI === 'true' ? 'ci' : undefined);
  if (options.ci && options.profile && options.profile !== 'ci') {
    throw new Error('--ci cannot be combined with a non-ci --profile.');
  }
  if (!options.skipDocs && adoptedModules.has('docs')) {
    const docs = await validateRepositoryDocs(
      context.root,
      config,
      options.docsRoot,
    );
    add(docs.diagnostics);
    for (const document of docs.documents) {
      if (
        document.data.type === 'decision' &&
        document.data.status === 'accepted'
      ) {
        acceptedDecisions.add(document.data.id);
      }
    }
  }
  const structure = await analyzeWorkspaceStructure(
    context.root,
    context.projectGraph,
    config,
    acceptedDecisions,
    adoptedStructuralRules(config),
  );
  diagnostics.push(...structure.diagnostics);
  rawDiagnostics.push(...structure.rawDiagnostics);
  add(
    await checkProjectPreflights(context.projectGraph, (executable) =>
      executableIsAvailable(executable, context.root),
    ),
  );
  // Advisory: reported as warnings outside structural rule budgets, so
  // adopters see undeclared workspace imports and split UI singletons
  // without a new failing rule.
  add(
    inspectWorkspaceDependencies(
      context.root,
      context.projectGraph,
    ).findings.map((finding) => ({
      severity: 'warning' as const,
      code: 'workspace-dependencies',
      ...(finding.evidence[0]?.endsWith('package.json')
        ? { path: finding.evidence[0] }
        : {}),
      message:
        `${finding.summary}${finding.state === 'multiple-installed-singletons' ? ` (${finding.evidence.join('; ')})` : ''} ${finding.recommendation ?? ''}`.trim(),
    })),
  );
  add(cargoCacheFindings(context.root, context.projectGraph));
  add(validateInstalledSkills(context.root));
  add(findGeminiContext(context.root));
  const enforced =
    options.ci === true ||
    process.env.CI === 'true' ||
    packageSourceProfile === 'ci' ||
    packageSourceProfile === 'release';
  const staleAgents = staleAgentsParts(
    context.root,
    context.projectGraph,
    config,
  );
  add(
    validateManagedArtifactRegistry(
      context.root,
      new Set(staleAgents.flatMap(({ artifacts }) => artifacts)),
    ),
  );
  add(
    // Local work is never blocked halfway through a change.
    staleAgents.map(({ id, message, advice, paths }) => ({
      severity: enforced ? ('error' as const) : ('warning' as const),
      code: AGENTS_FINDINGS[id].code,
      path: paths[0],
      message: `${message}. ${advice}`,
    })),
  );
  const excludedNames = [
    ...new Set(
      (typeof options.excludeProjects === 'string'
        ? [options.excludeProjects]
        : (options.excludeProjects ?? [])
      )
        .flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (excludedNames.length && !packageSourceProfile)
    throw new Error(
      '--excludeProjects scopes package-source validation; select --profile (or --ci) as well.',
    );
  const unknown = excludedNames.filter(
    (name) => !context.projectGraph?.nodes[name],
  );
  if (unknown.length)
    throw new Error(
      `--excludeProjects names unknown projects: ${unknown.join(', ')}.`,
    );
  if (packageSourceProfile)
    add(
      await validatePackageSources(context.root, config, {
        profile: packageSourceProfile,
        excludedProjects: excludedNames.map((name) => ({
          name,
          root: context.projectGraph.nodes[name].data.root,
        })),
      }),
    );
  const runtime = workspaceRuntimeFindings(context.root, {
    ci: packageSourceProfile === 'ci' || packageSourceProfile === 'release',
  });
  const information = runtime.filter(
    ({ severity }) => severity === 'information',
  );
  add(
    runtime.flatMap(({ code, message, path, severity }) =>
      severity === 'information'
        ? []
        : [{ code, message, severity, ...(path ? { path } : {}) }],
    ),
  );
  const baseline = evaluateIdentityBaseline(structure.diagnostics, config);
  diagnostics.push(...baseline.errors);
  diagnostics.push(...checkAdoptionRatchets(diagnostics, config));
  return {
    config,
    diagnostics,
    rawDiagnostics,
    information,
    structure,
    baseline,
  };
}

/**
 * Names a file for the report, for a caller that can't rely on stdout: Nx adds
 * lines of its own, or prints only a summary.
 */
export const CHECK_OUTPUT_FILE = 'MEGAMONO_CHECK_OUTPUT_FILE';

function printReport(report: object): void {
  const text = JSON.stringify(report, null, 2);
  const file = process.env[CHECK_OUTPUT_FILE];
  // It never replaces a file that's already there.
  if (file) writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
  else logger.info(text);
}

const runExecutor: PromiseExecutor<CheckExecutorSchema> = async (
  options,
  context,
) => {
  try {
    const {
      config,
      diagnostics,
      rawDiagnostics,
      information,
      structure,
      baseline,
    } = await collectCheckFindings(options, context);
    const success = !hasErrors(diagnostics);
    if (options.json) {
      printReport({
        schemaVersion: 1,
        purpose: 'validation',
        success,
        policy: {
          warningBaseline: config.adoption.warningBaseline ?? null,
          ratchets: config.adoption.ratchets,
        },
        raw: rawDiagnostics,
        allowed: structure.allowed,
        ...(structure.extensionRuntime
          ? { extensionRuntime: structure.extensionRuntime }
          : {}),
        baselined: baseline.baselined,
        new: baseline.new,
        resolved: baseline.resolved,
        errors: diagnostics.filter(
          (diagnostic) => diagnostic.severity === 'error',
        ),
        diagnostics,
        information,
      });
      return { success };
    }
    for (const diagnostic of diagnostics) {
      const message = formatDiagnostic(diagnostic);
      if (diagnostic.severity === 'error') logger.error(message);
      else logger.warn(message);
    }
    for (const { code, message } of information)
      logger.info(`INFO ${code} ${message}`);
    if (!success) return { success: false };
    if (options.verbose) logger.info('Megamono structural checks passed.');
    return { success: true };
  } catch (error) {
    if (options.json) {
      const diagnostic: Diagnostic = {
        severity: 'error',
        code: 'check-failed',
        message: (error as Error).message,
      };
      printReport({
        schemaVersion: 1,
        purpose: 'validation',
        success: false,
        raw: [],
        allowed: [],
        baselined: [],
        new: [],
        resolved: [],
        errors: [diagnostic],
        diagnostics: [diagnostic],
      });
      return { success: false };
    }
    logger.error((error as Error).message);
    return { success: false };
  }
};

export default runExecutor;
