import type { ESLint, Linter, Rule } from 'eslint';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { MegamonoConfig } from '../lib/config';
import { docsVisibilityBoundary } from './rules/docs-visibility-boundary';
import { noBareJsxStrings } from './rules/no-bare-jsx-strings';
import { noDeepRelativeImports } from './rules/no-deep-relative-imports';
import { platformBoundary } from './rules/platform-boundary';
import {
  policyWorkspaceRoot,
  withBoundaryAllowances,
} from './reviewed-boundaries';
import { createReactConfig, withReactConfig } from './react-config';

type ConfigInput = Pick<MegamonoConfig, 'conventions'> & {
  readonly docs?: Pick<MegamonoConfig['docs'], 'root'>;
};

type RuleSeverity = Linter.RuleSeverity | 'off' | 'warn' | 'error';

function severity(
  config: Pick<MegamonoConfig, 'conventions'>,
  rule: keyof MegamonoConfig['conventions']['rules'],
  fallback: RuleSeverity,
): RuleSeverity {
  const configured = config.conventions.rules[rule]?.severity;
  return configured === 'warning' ? 'warn' : (configured ?? fallback);
}

/**
 * Nx's ESLint plugin, as the repository's own config gets it. ESLint accepts a
 * plugin that two entries register only when both give the same object.
 */
function nxEslintPlugin(): ESLint.Plugin | undefined {
  // Lint often runs in a project's folder, and that may have its own copy.
  const root = policyWorkspaceRoot(process.cwd());
  const require = createRequire(join(root, 'package.json'));
  let path: string;
  try {
    path = require.resolve('@nx/eslint-plugin');
  } catch {
    return undefined;
  }
  return require(path) as ESLint.Plugin;
}

const rules = {
  'docs-visibility-boundary': docsVisibilityBoundary,
  'no-bare-jsx-strings': noBareJsxStrings,
  'no-deep-relative-imports': noDeepRelativeImports,
  'platform-boundary': platformBoundary,
} satisfies Record<string, Rule.RuleModule>;

export const megamonoEslintPlugin = {
  meta: { name: '@megamono/plugin', version: '0.0.1' },
  rules,
  withBoundaryAllowances,
  createReactConfig,
  withReactConfig,
  createConfig(config: ConfigInput): Linter.Config {
    const nx = nxEslintPlugin();
    return {
      name: '@megamono/plugin/recommended',
      // Not `files`: that would also lint files the repository's own config
      // doesn't, such as TypeScript without a parser for it.
      ignores: [
        '**/*',
        '!**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}',
        '**/eslint.config.{js,cjs,mjs,ts,cts,mts}',
      ],
      plugins: { megamono: megamonoEslintPlugin, ...(nx ? { '@nx': nx } : {}) },
      rules: {
        // A rule whose plugin is missing stops ESLint from reading the config.
        ...(nx
          ? {
              '@nx/enforce-module-boundaries': severity(
                config,
                'module-boundaries',
                'error',
              ),
            }
          : {}),
        'megamono/docs-visibility-boundary':
          severity(config, 'docs-visibility-boundary', 'error') === 'off'
            ? 'off'
            : [
                severity(config, 'docs-visibility-boundary', 'error'),
                { workspaceRoot: process.cwd() },
              ],
        'megamono/no-deep-relative-imports':
          severity(config, 'no-deep-relative-imports', 'error') === 'off'
            ? 'off'
            : [
                severity(config, 'no-deep-relative-imports', 'error'),
                { workspaceRoot: process.cwd() },
              ],
        'megamono/platform-boundary':
          severity(config, 'platform-boundary', 'error') === 'off'
            ? 'off'
            : [
                severity(config, 'platform-boundary', 'error'),
                {
                  workspaceRoot: process.cwd(),
                  ...(config.docs ? { docsRoot: config.docs.root } : {}),
                },
              ],
        'megamono/no-bare-jsx-strings': severity(
          config,
          'no-bare-jsx-strings',
          'warn',
        ),
      },
    };
  },
};

export default megamonoEslintPlugin;
