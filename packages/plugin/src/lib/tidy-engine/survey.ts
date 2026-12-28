import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectGraph } from '@nx/devkit';
import { collectCheckFindings } from '../../executors/check/check';
import { AGENTS_FINDINGS } from '../agents/freshness';
import type { Diagnostic } from '../diagnostics';
import { DOCS_PROJECT_LOCATION, validateRepositoryDocs } from '../docs';
import { docsLayoutDecisions } from '../docs-relayout';
import { featureSpecId } from '../feature-docs';
import {
  HealthConfigurationError,
  healthUsesDocs,
  runRepositoryHealth,
  type RepositoryHealthReport,
} from '../health';
import { packageManagerAdapter } from '../package-manager';
import { installedNxFindings } from '../workspace-runtime';
import type { TidyFinding, TidyProfile, TidySurvey } from './types';

/** Documents these are about are missing from the corpus the checks return. */
const UNREADABLE = new Set(['docs-front-matter', 'docs-placement']);

export interface TidySurveyOptions {
  readonly root: string;
  readonly graph: ProjectGraph;
  readonly config?: string;
  readonly docsRoot?: string;
  readonly profile?: TidyProfile;
  readonly now?: Date;
  /** Skip running health again when the caller already has its report. */
  readonly health?: RepositoryHealthReport;
}

/** Run check and health, without writing anything. */
export async function surveyWorkspace(
  options: TidySurveyOptions,
): Promise<TidySurvey> {
  const root = realpathSync(options.root);
  const now = options.now ?? new Date();
  const { config, diagnostics, baseline } = await collectCheckFindings(
    {
      ...(options.config ? { config: options.config } : {}),
      ...(options.docsRoot ? { docsRoot: options.docsRoot } : {}),
      ...(options.profile ? { profile: options.profile } : {}),
    },
    { root, projectGraph: options.graph },
  );
  const docsRoot = options.docsRoot ?? config.docs.root;
  // Unlike `megamono:health`, this carries on when a document has a problem:
  // those problems are part of what there is to tidy.
  const docs = healthUsesDocs(config)
    ? await validateRepositoryDocs(root, config, docsRoot)
    : { documents: [], diagnostics: [] };
  const health =
    options.health ??
    (await runRepositoryHealth({
      workspaceRoot: root,
      graph: options.graph,
      config,
      documents: docs.documents,
      now,
    }).catch((error: Error) => {
      if (error instanceof HealthConfigurationError)
        throw new Error(`megamono:health can't run: ${error.message}`, {
          cause: error,
        });
      throw error;
    }));
  const reviewed = new Set(
    baseline.baselined.map(({ diagnostic }) => diagnostic),
  );
  return {
    root,
    graph: options.graph,
    config,
    docsRoot,
    ...(options.profile ? { profile: options.profile } : {}),
    now,
    documents: docs.documents,
    documentsReadable: !docs.diagnostics.some(({ code }) =>
      UNREADABLE.has(code),
    ),
    diagnostics: [
      // Health lists reviewed debt itself.
      ...diagnostics.filter((diagnostic) => !reviewed.has(diagnostic)),
      // A workspace from before modules has docs that check leaves to
      // `megamono-docs:validate`, and that health still needs to be valid.
      ...(config.adoption.modules.includes('docs') ? [] : docs.diagnostics),
    ],
    health,
  };
}

function fromDiagnostic(
  diagnostic: Diagnostic,
  survey: TidySurvey,
): TidyFinding {
  const { code, message, severity, path, subject, files } = diagnostic;
  const node = path ? survey.graph.nodes[path] : undefined;
  const docsPath =
    path && code.startsWith('docs-') ? `${survey.docsRoot}/${path}` : undefined;
  return {
    source: 'check',
    code,
    message,
    severity,
    ...(node
      ? { project: path, path: node.data.root }
      : docsPath && existsSync(join(survey.root, docsPath))
        ? { path: docsPath }
        : path
          ? { path }
          : {}),
    ...(subject ? { subject } : {}),
    ...(files ? { files } : {}),
  };
}

function fromHealth(
  finding: RepositoryHealthReport['findings'][number],
  survey: TidySurvey,
): TidyFinding {
  const [first] = finding.evidence;
  const document = survey.documents.find(
    ({ relativePath }) => relativePath === first,
  );
  const node =
    finding.check === 'orphaned-libraries'
      ? survey.graph.nodes[finding.fingerprint]
      : undefined;
  const path = document
    ? `${survey.docsRoot}/${document.relativePath}`
    : first && existsSync(join(survey.root, first))
      ? first
      : undefined;
  return {
    source: 'health',
    code: finding.state,
    check: finding.check,
    fingerprint: finding.fingerprint,
    message: finding.summary,
    severity: finding.severity,
    evidence: finding.evidence,
    ...(node
      ? { project: finding.fingerprint, path: node.data.root }
      : path
        ? { path }
        : {}),
  };
}

/** The questions about the docs layout, each with the command that previews it. */
function layoutFindings(survey: TidySurvey): readonly TidyFinding[] {
  const { config, docsRoot, documents } = survey;
  const { nx } = packageManagerAdapter(config.conventions.packageManager);
  return docsLayoutDecisions(documents, {
    ...config,
    docs: { ...config.docs, root: docsRoot },
  }).map(({ code, summary, files, target }) => ({
    source: 'survey',
    code,
    message: summary,
    files: files.map((path) => ({ path })),
    command: `${nx} run ${target}`,
  }));
}

/** Feature libraries whose README names a spec that's gone or no longer applies. */
function featureFindings(survey: TidySurvey): readonly TidyFinding[] {
  if (!survey.documentsReadable || !healthUsesDocs(survey.config)) return [];
  return Object.values(survey.graph.nodes).flatMap(({ name, data }) => {
    if (!data.tags?.includes('type:feature')) return [];
    const path = `${data.root}/README.md`;
    const readme = join(survey.root, path);
    const id = existsSync(readme)
      ? featureSpecId(readFileSync(readme, 'utf8'))
      : undefined;
    if (!id) return [];
    const spec = survey.documents.find((document) => document.data.id === id);
    const status = spec?.data.status;
    if (status === 'draft' || status === 'accepted') return [];
    return [
      {
        source: 'survey' as const,
        code: spec ? 'feature-spec-retired' : 'feature-spec-missing',
        message: spec
          ? `${name} was built for ${id}, which is ${status}`
          : `${name} names ${id} as its spec, and there's no document with that ID`,
        project: name,
        path,
      },
    ];
  });
}

/**
 * Check and health overlap: both report undeclared dependencies, edited or missing
 * managed files, and an AGENTS.md that is out of date. Each problem is listed once.
 */
export function surveyFindings(survey: TidySurvey): readonly TidyFinding[] {
  const health = (survey.health?.findings ?? []).map((finding) =>
    fromHealth(finding, survey),
  );
  const healthHasDependencies =
    survey.health !== undefined &&
    survey.health.coverage['dependency-alignment'].status !== 'skipped';
  const layout = layoutFindings(survey);
  const checked = survey.diagnostics
    .filter(
      ({ code }) => code !== 'workspace-dependencies' || !healthHasDependencies,
    )
    // One question covers every document that's in the other layout's place. The
    // same code also reports a project missing from `projects`, which stays.
    .filter(
      ({ code, message }) =>
        code !== DOCS_PROJECT_LOCATION ||
        layout.length === 0 ||
        !message.includes('megamono-docs:relayout'),
    )
    .map((diagnostic) => fromDiagnostic(diagnostic, survey));
  const reported = new Set(
    checked
      .filter(({ code }) => code.startsWith('managed-artifact-'))
      .map(({ code, path }) => `${code.split('-').at(-1)}:${path}`),
  );
  const agents = new Set<string>(
    Object.values(AGENTS_FINDINGS).map(({ code }) => code),
  );
  return [
    ...checked,
    ...layout,
    ...featureFindings(survey),
    ...installedNxFindings(survey.root).map(
      ({ code, message }): TidyFinding => ({
        source: 'survey',
        code,
        severity: 'warning',
        message,
      }),
    ),
    // The check always reports a stale AGENTS.md too, with the same codes.
    ...health.filter(
      ({ code, path, evidence }) =>
        !agents.has(code) &&
        (!/^managed-(?:artifact|skill)-(?:modified|missing)$/.test(code) ||
          !reported.has(`${code.split('-').at(-1)}:${path ?? evidence?.[0]}`)),
    ),
  ];
}
