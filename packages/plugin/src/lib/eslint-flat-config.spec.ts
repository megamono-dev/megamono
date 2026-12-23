import ts = require('typescript');
import {
  appendEslintFlatConfig,
  locateEslintFlatConfig,
  prependEslintFlatConfig,
  prependEslintImports,
  wrapEslintBoundaryAllowances,
  hasBoundaryAllowanceEslintActivation,
} from './eslint-flat-config';

describe('syntax-aware ESLint flat config editing', () => {
  it.each([
    'export default []',
    'export default [];',
    'import config from "./megamono.json" with { type: "json" };\nexport default [];',
    'export\n default /* array */ ([{ files: ["**/*.ts"] }])',
    'export default [config // trailing line comment\n]',
    'export default [config /* trailing block comment */]',
    'export default [config, // comma already present\n]',
    'export default [/* empty comment */]',
    'export default [config /* comma in comment , */]',
    'export default [config]\nconst unrelated = ["fake ];"];',
    'export default [config]\r\n// final comment ];',
  ])(
    'inserts into the exported array and preserves surrounding bytes: %s',
    (source) => {
      const result = appendEslintFlatConfig(source, '  addedConfig,');
      if (result === undefined) throw new Error('Expected edited config');
      expect(result).toBeTypeOf('string');
      expect(locateEslintFlatConfig(result)).toBeDefined();
      const file = ts.createSourceFile(
        'eslint.config.mjs',
        result,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS,
      );
      const exported = file.statements.find(ts.isExportAssignment);
      if (!exported) throw new Error('Expected default export');
      let expression = exported.expression;
      while (ts.isParenthesizedExpression(expression))
        expression = expression.expression;
      expect(ts.isArrayLiteralExpression(expression)).toBe(true);
      if (!ts.isArrayLiteralExpression(expression))
        throw new Error('Expected array');
      expect(expression.elements.at(-1)?.getText(file)).toBe('addedConfig');
      const location = locateEslintFlatConfig(source);
      if (!location) throw new Error('Expected array location');
      let expected = source.slice(0, location.closing);
      if (location.separatorAt !== undefined)
        expected = `${expected.slice(0, location.separatorAt)},${expected.slice(location.separatorAt)}`;
      expect(result.startsWith(expected)).toBe(true);
      expect(result.endsWith(source.slice(location.closing))).toBe(true);
    },
  );

  it.each([
    [
      'const config = [own]; export default config;',
      'const config = [\nadded,\nown]',
    ],
    [
      'const config = [own];\nmodule.exports = config;',
      'const config = [\nadded,\nown]',
    ],
    ['module.exports = [own];', 'module.exports = [\nadded,\nown]'],
    [
      "import { defineConfig } from 'eslint/config'; export default defineConfig([own]);",
      'defineConfig([\nadded,\nown])',
    ],
    [
      "const { defineConfig: define } = require('eslint/config'); module.exports = define(own, other);",
      'define(\nadded,\nown, other)',
    ],
    [
      "import tseslint from 'typescript-eslint'; export default tseslint.config(...own);",
      'tseslint.config(\nadded,\n...own)',
    ],
    [
      "import { config } from 'typescript-eslint'; export default config();",
      'export default config(\nadded,\n)',
    ],
    [
      "const tseslint = require('typescript-eslint'); const eslintConfig = tseslint.config([own]); module.exports = eslintConfig;",
      'tseslint.config([\nadded,\nown])',
    ],
  ])('adds the first entry to: %s', (source, expected) => {
    const updated = prependEslintFlatConfig(source, 'added,');
    expect(updated).toContain(expected);
    expect(updated?.replace('\nadded,\n', '')).toBe(source);
  });

  it('keeps comments and directives that only count at the top first', () => {
    const add = (source: string) => prependEslintImports(source, 'IMPORTS\n');
    expect(add('// @ts-check\n\nimport a from "a";\n')).toBe(
      '// @ts-check\nIMPORTS\n\nimport a from "a";\n',
    );
    expect(add("#!/usr/bin/env node\n'use strict';\nconst a = 1;\n")).toBe(
      "#!/usr/bin/env node\n'use strict';\nIMPORTS\nconst a = 1;\n",
    );
    expect(add('// about this file\nconst a = 1;\n')).toBe(
      'IMPORTS\n// about this file\nconst a = 1;\n',
    );
  });

  it('puts a required separator before, not inside, trailing comments', () => {
    expect(
      appendEslintFlatConfig('export default [config // keep\n]', '  added,'),
    ).toBe('export default [config, // keep\n  added,\n]');
  });

  it.each([
    'let config = []; export default config;',
    'const config = make(); export default config;',
    'export default [].concat([]);',
    'export default antfu([]);',
    "import { defineConfig } from 'other'; export default defineConfig([]);",
    'export default []; module.exports = [];',
    'export default defineConfig([]);',
    'export default {}; const unrelated = [];',
    '// export default []\nconst config = [];',
    'export default [',
    'export default []; export default [];',
  ])(
    'rejects malformed or unsupported export shapes without guessing: %s',
    (source) => {
      expect(locateEslintFlatConfig(source)).toBeUndefined();
      expect(appendEslintFlatConfig(source, 'added,')).toBeUndefined();
    },
  );
});

describe('canonical v2 boundary policy wrapper', () => {
  const imports =
    "import megamonoPlugin from '@megamono/plugin/eslint';\nimport megamonoConfig from './megamono.json' with { type: 'json' };\n";
  it('wraps exactly once while preserving comments and consumer rule order', () => {
    const source =
      imports +
      'export default [\n  megamonoPlugin.createConfig(megamonoConfig),\n  consumerConfig // keep\n];\n';
    const result = wrapEslintBoundaryAllowances(source);
    expect(result).toBeDefined();
    expect(result).toContain('withBoundaryAllowances(megamonoConfig, [');
    expect(result).toContain('consumerConfig // keep\n]);');
    expect(hasBoundaryAllowanceEslintActivation(result ?? '')).toBe(true);
    expect(wrapEslintBoundaryAllowances(result ?? '')).toBe(result);
    expect(appendEslintFlatConfig(result ?? '', '  nextConfig,')).toContain(
      'consumerConfig, // keep\n  nextConfig,\n]);',
    );
  });
  it.each([
    'export default fake.withBoundaryAllowances(megamonoConfig, []);',
    'export default megamonoPlugin.withBoundaryAllowances(otherConfig, []);',
    'export default megamonoPlugin.withBoundaryAllowances(megamonoConfig, factory());',
    'export default megamonoPlugin.withBoundaryAllowances(megamonoConfig, megamonoPlugin.withBoundaryAllowances(megamonoConfig, []));',
  ])(
    'refuses unsupported wrappers without inventing an activation: %s',
    (source) => {
      expect(locateEslintFlatConfig(source)).toBeUndefined();
      expect(wrapEslintBoundaryAllowances(source)).toBeUndefined();
      expect(hasBoundaryAllowanceEslintActivation(source)).toBe(false);
    },
  );
  it('wraps a config helper and a named config', () => {
    const helper = `${imports}import { defineConfig } from 'eslint/config';\nexport default defineConfig([megamonoPlugin.createConfig(megamonoConfig), own]);\n`;
    const wrappedHelper = wrapEslintBoundaryAllowances(helper) ?? '';
    expect(wrappedHelper).toContain(
      'withBoundaryAllowances(megamonoConfig, defineConfig([',
    );
    expect(hasBoundaryAllowanceEslintActivation(wrappedHelper)).toBe(true);
    const named = `${imports}const config = [megamonoPlugin.createConfig(megamonoConfig)];\nexport default config;\n`;
    const wrappedNamed = wrapEslintBoundaryAllowances(named) ?? '';
    expect(wrappedNamed).toContain(
      'const config = megamonoPlugin.withBoundaryAllowances(megamonoConfig, [',
    );
    expect(hasBoundaryAllowanceEslintActivation(wrappedNamed)).toBe(true);
  });
  it('requires canonical imports and a real createConfig call', () => {
    const array =
      'export default megamonoPlugin.withBoundaryAllowances(megamonoConfig, [megamonoPlugin.createConfig(megamonoConfig)]);';
    expect(hasBoundaryAllowanceEslintActivation(array)).toBe(false);
    expect(
      hasBoundaryAllowanceEslintActivation(
        imports.replace('@megamono/plugin/eslint', 'other-plugin') + array,
      ),
    ).toBe(false);
    expect(
      hasBoundaryAllowanceEslintActivation(
        imports +
          array.replace(
            'megamonoPlugin.createConfig(megamonoConfig)',
            '/* megamonoPlugin.createConfig(megamonoConfig) */',
          ),
      ),
    ).toBe(false);
    expect(hasBoundaryAllowanceEslintActivation(imports + array)).toBe(true);
    expect(
      hasBoundaryAllowanceEslintActivation(
        imports +
          'const unused = megamonoPlugin.createConfig(megamonoConfig); export default megamonoPlugin.withBoundaryAllowances(megamonoConfig, []);',
      ),
    ).toBe(false);
  });
});
