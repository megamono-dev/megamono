import { logger, updateJson, type Tree } from '@nx/devkit';
import semver = require('semver');
import { adoptionEslintPackages } from './eslint-setup';
import { leaveLinked } from './workspace-links';

export interface DependencyRequirement {
  readonly name: string;
  readonly range: string;
  readonly installIfMissing?: boolean;
  readonly reason: string;
  /** Require every allowed version, rather than one overlap, to be supported. */
  readonly requireFullRange?: boolean;
}

/** Shared docs/content floor is compatible with the qualified Playstack Zod peer. */
export const GENERATED_ZOD_RANGE = '^4.6.5';

export interface DependencyAssessment extends DependencyRequirement {
  readonly action: 'add' | 'retain' | 'conflict' | 'absent';
  readonly current?: string;
  readonly section?: 'dependencies' | 'devDependencies' | 'peerDependencies';
  readonly message: string;
}

const dependencySections = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
] as const;

function manifest(tree: Tree): Record<string, unknown> {
  try {
    return JSON.parse(tree.read('package.json', 'utf8') ?? '{}') as Record<
      string,
      unknown
    >;
  } catch {
    return {};
  }
}

export function assessDependencyRequirements(
  tree: Tree,
  requirements: readonly DependencyRequirement[],
): readonly DependencyAssessment[] {
  const value = manifest(tree);
  return requirements.map((requirement) => {
    const declarations = dependencySections.flatMap((section) => {
      const dependencies = value[section];
      if (
        !dependencies ||
        typeof dependencies !== 'object' ||
        Array.isArray(dependencies)
      )
        return [];
      const current = (dependencies as Record<string, unknown>)[
        requirement.name
      ];
      return typeof current === 'string' ? [{ section, current }] : [];
    });
    if (declarations.length === 0) {
      const action = requirement.installIfMissing ? 'add' : 'absent';
      return {
        ...requirement,
        action,
        message: requirement.installIfMissing
          ? `Add ${requirement.name}@${requirement.range}: ${requirement.reason}`
          : `${requirement.name} is not installed; no compatibility check is required.`,
      };
    }
    if (declarations.length > 1) {
      return {
        ...requirement,
        action: 'conflict',
        message: `${requirement.name} is declared in multiple dependency sections; consolidate it before adoption.`,
      };
    }
    const [{ section, current }] = declarations;
    const currentRange = semver.validRange(current);
    const requiredRange = semver.validRange(requirement.range);
    const compatible =
      currentRange !== null &&
      requiredRange !== null &&
      (requirement.requireFullRange ? semver.subset : semver.intersects)(
        currentRange,
        requiredRange,
        {
          includePrerelease: true,
        },
      );
    return {
      ...requirement,
      action: compatible ? 'retain' : 'conflict',
      current,
      section,
      message: compatible
        ? `Retain ${requirement.name}@${current} from ${section}; it satisfies ${requirement.range}.`
        : `${requirement.name}@${current} from ${section} is incompatible with required ${requirement.range}: ${requirement.reason}${requirement.requireFullRange ? ' Every version admitted by the declaration must satisfy this range. Review and update the declaration explicitly before retrying.' : ''}`,
    };
  });
}

export function workspaceInitDependencyRequirements(
  modules: ReadonlySet<string>,
): readonly DependencyRequirement[] {
  return [
    {
      name: 'nx',
      range: '>=17 <25',
      reason: 'Megamono core adoption supports Nx 17 through 24.',
    },
    {
      name: 'typescript',
      range: '>=5.2 <7',
      reason: 'Megamono core adoption supports TypeScript 5.2 through 6.',
    },
    ...(modules.has('lint')
      ? [
          {
            name: 'eslint',
            range: '>=8 <11',
            reason: 'Megamono lint wiring requires a supported ESLint peer.',
          },
        ]
      : []),
    ...(modules.has('docs')
      ? [
          {
            name: '@content-collections/core',
            range: '0.15.3',
            installIfMissing: true,
            reason: 'The repository documentation loader uses this API.',
          },
          {
            name: 'zod',
            range: GENERATED_ZOD_RANGE,
            installIfMissing: true,
            requireFullRange: true,
            reason:
              'Generated repository document schemas share the qualified Zod floor with Playstack validation.',
          },
        ]
      : []),
  ];
}

export function workspaceInitDependencyAssessments(
  tree: Tree,
  modules: ReadonlySet<string>,
  options: { readonly bootstrap?: boolean } = {},
): readonly DependencyAssessment[] {
  const requirements = workspaceInitDependencyRequirements(modules);
  // The root ESLint config can't load Megamono's rules without these.
  // create-megamono has its own pinned packages.
  const eslint =
    modules.has('lint') && !options.bootstrap
      ? adoptionEslintPackages(tree)
      : {};
  return assessDependencyRequirements(tree, [
    ...requirements.filter(({ name }) => !(name in eslint)),
    ...Object.entries(eslint).map(([name, range]) => ({
      name,
      range,
      installIfMissing: true,
      reason: 'The root ESLint config needs it.',
    })),
  ]);
}

/** Ranges that 0.1.0-next.0 wrote and that workspace-init now refuses. */
const RANGES_FROM_NEXT_0: Readonly<Record<string, string>> = {
  '@content-collections/core': '0.15.2',
  zod: '>=4.1 <5',
};

/**
 * Replace the ranges an earlier Megamono wrote with the ones it needs now. A
 * range that anyone changed is the owner's, so it stays.
 */
export function updateMegamonoRanges(
  tree: Tree,
  modules: ReadonlySet<string>,
): void {
  for (const {
    name,
    action,
    section,
    current,
    range,
  } of workspaceInitDependencyAssessments(tree, modules)) {
    if (action !== 'conflict' || !section || !current) continue;
    if (RANGES_FROM_NEXT_0[name] !== current) continue;
    if (leaveLinked(tree, 'package.json')) return;
    updateJson(tree, 'package.json', (value) => ({
      ...value,
      [section]: { ...value[section], [name]: range },
    }));
    logger.info(`package.json: ${name} is ${range} instead of ${current}.`);
  }
}
