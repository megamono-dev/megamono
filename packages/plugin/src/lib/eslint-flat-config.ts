import ts = require('typescript');

/** ESLint's own lookup order: the first of these at the root is the one it reads. */
export const ESLINT_FLAT_CONFIG_FILES = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
] as const;

export function findEslintFlatConfig(
  exists: (path: string) => boolean,
  root = '.',
): string | undefined {
  return ESLINT_FLAT_CONFIG_FILES.map((file) =>
    root === '.' ? file : `${root}/${file}`,
  ).find(exists);
}

interface FlatConfigEntries {
  /** The bracket before the first entry: `[`, or `(` of a config helper. */
  opening: number;
  closing: number;
  separatorAt?: number;
  /** The whole exported value, for wrapping. */
  start: number;
  end: number;
  wrapped: boolean;
  module: 'esm' | 'cjs';
}

interface Binding {
  readonly module: string;
  /** The export it names: `default` for the module itself, `*` for a namespace. */
  readonly name: string;
}

const parseConfig = (source: string) =>
  ts.createSourceFile(
    'eslint.config.mjs',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );

function withoutParentheses(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression))
    expression = expression.expression;
  return expression;
}

/** `require('x')`, or `require('x').name`. */
function requiredModule(
  expression: ts.Expression | undefined,
): Binding | undefined {
  if (!expression) return undefined;
  const value = withoutParentheses(expression);
  if (ts.isPropertyAccessExpression(value)) {
    const required = requiredModule(value.expression);
    return required?.name === 'default'
      ? { module: required.module, name: value.name.text }
      : undefined;
  }
  return ts.isCallExpression(value) &&
    ts.isIdentifier(value.expression) &&
    value.expression.text === 'require' &&
    value.arguments.length === 1 &&
    ts.isStringLiteral(value.arguments[0])
    ? { module: value.arguments[0].text, name: 'default' }
    : undefined;
}

/** What each top-level import or `require` in the file is bound to. */
function importedBindings(file: ts.SourceFile): ReadonlyMap<string, Binding> {
  const bindings = new Map<string, Binding>();
  for (const statement of file.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const module = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.name)
        bindings.set(clause.name.text, { module, name: 'default' });
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named))
        bindings.set(named.name.text, { module, name: '*' });
      else if (named)
        for (const element of named.elements)
          bindings.set(element.name.text, {
            module,
            name: (element.propertyName ?? element.name).text,
          });
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const required = requiredModule(declaration.initializer);
      if (!required) continue;
      const { name } = declaration;
      if (ts.isIdentifier(name)) bindings.set(name.text, required);
      else if (ts.isObjectBindingPattern(name) && required.name === 'default')
        for (const { name: local, propertyName } of name.elements)
          if (ts.isIdentifier(local))
            bindings.set(local.text, {
              module: required.module,
              name:
                propertyName && ts.isIdentifier(propertyName)
                  ? propertyName.text
                  : local.text,
            });
    }
  }
  return bindings;
}

/** ESLint's `defineConfig` or typescript-eslint's `config`: both take entries. */
function isConfigHelper(
  callee: ts.Expression,
  bindings: ReadonlyMap<string, Binding>,
): boolean {
  if (ts.isIdentifier(callee)) {
    const binding = bindings.get(callee.text);
    return (
      (binding?.name === 'defineConfig' &&
        ['eslint/config', '@eslint/config-helpers'].includes(binding.module)) ||
      (binding?.name === 'config' && binding.module === 'typescript-eslint')
    );
  }
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression)
  )
    return false;
  const binding = bindings.get(callee.expression.text);
  return (
    callee.name.text === 'config' &&
    binding?.module === 'typescript-eslint' &&
    ['default', '*'].includes(binding.name)
  );
}

interface ExportedValue {
  readonly expression: ts.Expression;
  /** The statements that must parse cleanly before the value can be edited. */
  readonly statements: readonly ts.Statement[];
  readonly module: 'esm' | 'cjs';
}

/** The one value that the file exports, directly or through a `const`. */
function exportedValue(file: ts.SourceFile): ExportedValue | undefined {
  const exports: ExportedValue[] = [];
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement)) {
      if (statement.isExportEquals) return undefined;
      exports.push({
        expression: withoutParentheses(statement.expression),
        statements: [statement],
        module: 'esm',
      });
    } else if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      statement.expression.left.getText(file) === 'module.exports'
    )
      exports.push({
        expression: withoutParentheses(statement.expression.right),
        statements: [statement],
        module: 'cjs',
      });
  }
  const [exported] = exports;
  if (exports.length !== 1) return undefined;
  const { expression } = exported;
  if (!ts.isIdentifier(expression)) return exported;
  // `const eslintConfig = [...]; export default eslintConfig;`, as Nx 24 writes.
  for (const statement of file.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    )
      continue;
    for (const { name, initializer } of statement.declarationList.declarations)
      if (initializer && ts.isIdentifier(name) && name.text === expression.text)
        return {
          expression: withoutParentheses(initializer),
          statements: [statement, ...exported.statements],
          module: exported.module,
        };
  }
  return undefined;
}

function isBoundaryWrapper(
  expression: ts.Expression,
): expression is ts.CallExpression {
  return (
    ts.isCallExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    ts.isIdentifier(expression.expression.expression) &&
    expression.expression.expression.text === 'megamonoPlugin' &&
    expression.expression.name.text === 'withBoundaryAllowances' &&
    expression.arguments.length === 2 &&
    ts.isIdentifier(expression.arguments[0]) &&
    expression.arguments[0].text === 'megamonoConfig'
  );
}

function locateEntries(
  file: ts.SourceFile,
):
  | { entries: FlatConfigEntries; elements: ts.NodeArray<ts.Expression> }
  | undefined {
  const exported = exportedValue(file);
  if (!exported) return undefined;
  const diagnostics = (
    file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }
  ).parseDiagnostics;
  // Older supported TypeScript parsers do not recognize newer JavaScript import
  // attributes. Only errors touching the export prevent locating its entries;
  // all surrounding repository-owned bytes remain untouched.
  if (
    diagnostics.some(
      ({ start, length }) =>
        start === undefined ||
        exported.statements.some(
          (statement) =>
            start <= statement.end &&
            start + (length ?? 0) >= statement.getStart(file),
        ),
    )
  )
    return undefined;
  const wrapped = isBoundaryWrapper(exported.expression);
  const value = isBoundaryWrapper(exported.expression)
    ? withoutParentheses(exported.expression.arguments[1])
    : exported.expression;
  const helper =
    ts.isCallExpression(value) &&
    isConfigHelper(value.expression, importedBindings(file))
      ? value
      : undefined;
  // In `defineConfig([...])` the entries are in the array.
  const container =
    helper?.arguments.length === 1 &&
    ts.isArrayLiteralExpression(withoutParentheses(helper.arguments[0]))
      ? withoutParentheses(helper.arguments[0])
      : value;
  const elements = ts.isArrayLiteralExpression(container)
    ? container.elements
    : helper?.arguments;
  if (!elements) return undefined;
  const last = elements.at(-1);
  return {
    elements,
    entries: {
      module: exported.module,
      wrapped,
      start: value.getStart(file),
      end: value.end,
      opening: elements.pos - 1,
      closing: container.end - 1,
      // Insert before trailing comments, never after a line comment that could
      // swallow the comma. The parser knows whether an actual comma is present.
      ...(last && !elements.hasTrailingComma ? { separatorAt: last.end } : {}),
    },
  };
}

/**
 * Locate the exported config's entries without evaluating code: an array, or
 * the arguments of `defineConfig` or `tseslint.config`, written in the export,
 * in a `const`, or in the canonical policy wrapper.
 */
export function locateEslintFlatConfig(
  source: string,
): FlatConfigEntries | undefined {
  return locateEntries(parseConfig(source))?.entries;
}

/** How the file spells its one export, or `undefined` if it has none or several. */
export function eslintConfigExport(
  source: string,
): 'export default' | 'module.exports =' | undefined {
  const file = parseConfig(source);
  const found = file.statements.flatMap((statement) =>
    ts.isExportAssignment(statement) && !statement.isExportEquals
      ? (['export default'] as const)
      : ts.isExpressionStatement(statement) &&
          /^module\.exports = /.test(statement.getText(file))
        ? (['module.exports ='] as const)
        : [],
  );
  return found.length === 1 ? found[0] : undefined;
}

/** Whether the config already uses Megamono's rules, however that was written. */
export function hasMegamonoEslintConfig(source: string): boolean {
  const file = parseConfig(source);
  const plugins = new Set(
    [...importedBindings(file)]
      .filter(([, { module }]) => module === '@megamono/plugin/eslint')
      .map(([name]) => name),
  );
  const uses = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'createConfig' &&
      ts.isIdentifier(node.expression.expression) &&
      plugins.has(node.expression.expression.text)) ||
    (ts.forEachChild(node, uses) ?? false);
  return plugins.size > 0 && uses(file);
}

/**
 * ESLint refuses two different objects for one plugin name. Megamono registers
 * the object that `import nx from '@nx/eslint-plugin'` gives. A namespace
 * import and FlatCompat's `plugins` each register another one.
 */
export function registersOwnNxPlugin(source: string): boolean {
  const file = parseConfig(source);
  const namesNx = (node: ts.Node) =>
    ts.isStringLiteral(node) &&
    ['@nx', '@nx/eslint-plugin'].includes(node.text);
  const registers = (node: ts.Node): boolean =>
    (ts.isPropertyAssignment(node) &&
      node.name.getText(file) === 'plugins' &&
      ts.isArrayLiteralExpression(node.initializer) &&
      node.initializer.elements.some(namesNx)) ||
    (ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'plugins' &&
      node.arguments.some(namesNx)) ||
    (ts.forEachChild(node, registers) ?? false);
  return (
    [...importedBindings(file).values()].some(
      ({ module, name }) => module === '@nx/eslint-plugin' && name === '*',
    ) || registers(file)
  );
}

/**
 * Add imports at the top, but after a `@ts-check` comment, a shebang or a
 * directive such as `'use strict'`: those only count at the top of the file.
 */
export function prependEslintImports(source: string, block: string): string {
  const file = parseConfig(source);
  const shebang = ts.getShebang(source)?.length ?? 0;
  const checks = (ts.getLeadingCommentRanges(source, shebang) ?? []).filter(
    ({ pos, end }) => /@ts-(?:no)?check\b/.test(source.slice(pos, end)),
  );
  let at = Math.max(shebang, checks.at(-1)?.end ?? 0);
  for (const statement of file.statements) {
    if (
      !ts.isExpressionStatement(statement) ||
      !ts.isStringLiteral(statement.expression)
    )
      break;
    at = statement.end;
  }
  if (at > 0) {
    const line = source.indexOf('\n', at);
    at = line === -1 ? source.length : line + 1;
  }
  const before = source.slice(0, at);
  return `${before}${before && !before.endsWith('\n') ? '\n' : ''}${block}${source.slice(at)}`;
}

/** Consumer entries follow defaults and therefore retain their rule severities. */
export function prependEslintFlatConfig(
  source: string,
  block: string,
): string | undefined {
  const array = locateEslintFlatConfig(source);
  if (!array) return undefined;
  return `${source.slice(0, array.opening + 1)}\n${block}\n${source.slice(array.opening + 1)}`;
}

/** Preserve all existing bytes; insert only a separator and the managed block. */
export function appendEslintFlatConfig(
  source: string,
  block: string,
): string | undefined {
  const array = locateEslintFlatConfig(source);
  if (!array) return undefined;
  let before = source.slice(0, array.closing);
  if (array.separatorAt !== undefined)
    before = `${before.slice(0, array.separatorAt)},${before.slice(array.separatorAt)}`;
  return `${before}${before.endsWith('\n') ? '' : '\n'}${block}\n${source.slice(array.closing)}`;
}

/** Preserve the config and repository bytes; never nest or guess a factory. */
export function wrapEslintBoundaryAllowances(
  source: string,
): string | undefined {
  const array = locateEslintFlatConfig(source);
  if (!array) return undefined;
  if (array.wrapped) return source;
  return `${source.slice(0, array.start)}megamonoPlugin.withBoundaryAllowances(megamonoConfig, ${source.slice(array.start, array.end)})${source.slice(array.end)}`;
}

/** Recognize the canonical imports and live config call, rather than comments/text. */
export function hasBoundaryAllowanceEslintActivation(source: string): boolean {
  const file = parseConfig(source);
  const located = locateEntries(file);
  if (!located?.entries.wrapped) return false;
  const bindings = importedBindings(file);
  const isDefault = (local: string, module: string) => {
    const binding = bindings.get(local);
    return binding?.module === module && binding.name === 'default';
  };
  return (
    isDefault('megamonoPlugin', '@megamono/plugin/eslint') &&
    isDefault('megamonoConfig', './megamono.json') &&
    located.elements.some(
      (node) =>
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'megamonoPlugin' &&
        node.expression.name.text === 'createConfig' &&
        node.arguments.length === 1 &&
        ts.isIdentifier(node.arguments[0]) &&
        node.arguments[0].text === 'megamonoConfig',
    )
  );
}
