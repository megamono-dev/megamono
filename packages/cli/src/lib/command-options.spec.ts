import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { commandHelp } from './command-help.js';
import { COMMANDS, type CommandPath } from './commands.js';

/**
 * Follows the code that each command runs, from its line in `runMegamonoCli`,
 * and collects the options that it reads on the way. A branch for another
 * command, such as `if (target === 'library')`, isn't followed.
 */
const files = readdirSync(__dirname)
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
  // These say what the help is. They read no arguments.
  .filter((file) => !['commands.ts', 'help-pages.ts'].includes(file));

const PATHS = Object.keys(COMMANDS) as CommandPath[];
const isGroup = (path: string) =>
  PATHS.some((other) => other.startsWith(`${path} `));

const parse = (sources: readonly string[]) =>
  sources.map((source, index) =>
    ts.createSourceFile(`${index}.ts`, source, ts.ScriptTarget.Latest, true),
  );

/** The functions and values that a file defines, by name. */
function definedIn(sources: readonly ts.SourceFile[]): Map<string, ts.Node> {
  const defined = new Map<string, ts.Node>();
  for (const statement of sources.flatMap((source) => [...source.statements]))
    if (ts.isFunctionDeclaration(statement) && statement.name)
      defined.set(statement.name.text, statement);
    else if (ts.isVariableStatement(statement))
      for (const { name, initializer } of statement.declarationList
        .declarations)
        if (ts.isIdentifier(name) && initializer)
          defined.set(name.text, initializer);
  return defined;
}

/** Whether a condition holds for a command, when it's about which one runs. */
function holds(test: ts.Expression, path: string): boolean | undefined {
  const [parent, word] = path.split(' ');
  if (ts.isParenthesizedExpression(test)) return holds(test.expression, path);
  if (ts.isPrefixUnaryExpression(test)) {
    const inner = holds(test.operand, path);
    return inner === undefined ? undefined : !inner;
  }
  // `verify` runs this for each kind it knows.
  if (ts.isIdentifier(test) && test.text === 'kind' && parent === 'verify')
    return true;
  if (
    ts.isCallExpression(test) &&
    test.expression.getText() === 'ADD_MODULE_SET.has'
  )
    return word === '<module>';
  if (!ts.isBinaryExpression(test)) return undefined;
  const { left, right, operatorToken } = test;
  const kind = operatorToken.kind;
  if (
    kind === ts.SyntaxKind.AmpersandAmpersandToken ||
    kind === ts.SyntaxKind.BarBarToken
  ) {
    const decides = kind === ts.SyntaxKind.BarBarToken;
    const sides = [holds(left, path), holds(right, path)];
    if (sides.includes(decides)) return decides;
    return sides.includes(undefined) ? undefined : !decides;
  }
  if (
    ts.isIdentifier(left) &&
    ts.isStringLiteral(right) &&
    word &&
    PATHS.some((other) => other === `${parent} ${right.text}`)
  ) {
    if (kind === ts.SyntaxKind.EqualsEqualsEqualsToken)
      return right.text === word;
    if (kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
      return right.text !== word;
  }
  return undefined;
}

const leaves = (node: ts.Statement): boolean =>
  ts.isBlock(node)
    ? node.statements.some(leaves)
    : ts.isReturnStatement(node) || ts.isThrowStatement(node);

/** Whether code looks for the things in a list, and doesn't pass them on. */
function isSearched(list: ts.Node): boolean {
  const { parent } = list;
  if (
    ts.isAsExpression(parent) ||
    ts.isSatisfiesExpression(parent) ||
    ts.isParenthesizedExpression(parent)
  )
    return isSearched(parent);
  return (
    ts.isPropertyAccessExpression(parent) ||
    ts.isNewExpression(parent) ||
    ts.isForOfStatement(parent) ||
    // A constant at the top of a file. `const` list, declaration, statement.
    (ts.isVariableDeclaration(parent) &&
      ts.isSourceFile(parent.parent.parent.parent))
  );
}

/** In a list of arguments for another program, and not one to look in. */
function isPassedOn(literal: ts.Node): boolean {
  for (let node = literal; node.parent; node = node.parent) {
    const { parent } = node;
    if (ts.isArrayLiteralExpression(parent)) return !isSearched(parent);
    if (
      !ts.isConditionalExpression(parent) &&
      !ts.isParenthesizedExpression(parent) &&
      !ts.isTemplateExpression(parent)
    )
      return false;
  }
  return false;
}

/** Whether a name is a parameter or variable of the function around it. */
function isLocal(name: ts.Identifier): boolean {
  const names = (node: ts.BindingName): boolean =>
    ts.isIdentifier(node)
      ? node.text === name.text
      : node.elements.some(
          (element) => ts.isBindingElement(element) && names(element.name),
        );
  for (let node: ts.Node = name.parent; node.parent; node = node.parent) {
    if (ts.isFunctionLike(node) && node.parameters.some((it) => names(it.name)))
      return true;
    if (
      ts.isBlock(node) &&
      node.statements.some(
        (statement) =>
          ts.isVariableStatement(statement) &&
          statement.declarationList.declarations.some((it) => names(it.name)),
      )
    )
      return true;
  }
  return false;
}

/** Other ways to write an option. */
const SPELLINGS: Readonly<Record<string, readonly string[]>> = {
  '--dryRun': ['--dry-run'],
  '--no-interactive': ['--interactive'],
  '--skipInstall': ['--skip-install'],
  '--playstack-': ['--playstack-web', '--playstack-api'],
};

/** Every way to write an option of any command. */
const ALL_NAMES = [
  ...Object.keys(SPELLINGS),
  ...PATHS.flatMap((path) =>
    commandHelp(path, COMMANDS).options.map(({ name }) => name),
  ),
];

function optionsReadBy(
  path: string,
  sources: readonly ts.SourceFile[],
): Set<string> {
  const defined = definedIn(sources);
  const read = new Set<string>();
  const seen = new Set<ts.Node>();
  const add = (flag: string) =>
    (SPELLINGS[flag] ?? [flag]).forEach((name) => read.add(name));

  function visit(node: ts.Node): void {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isTypeNode(node)) return;
    if (ts.isBlock(node)) {
      for (const statement of node.statements) {
        visit(statement);
        if (
          ts.isIfStatement(statement) &&
          holds(statement.expression, path) &&
          leaves(statement.thenStatement)
        )
          return;
      }
      return;
    }
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const [test, then, otherwise] = ts.isIfStatement(node)
        ? [node.expression, node.thenStatement, node.elseStatement]
        : [node.condition, node.whenTrue, node.whenFalse];
      const held = holds(test, path);
      visit(test);
      if (held !== false) visit(then);
      if (held !== true && otherwise) visit(otherwise);
      return;
    }
    // What an option is called in help, not one that the code reads.
    if (
      ts.isPropertyAssignment(node) &&
      ['name', 'syntax', 'description', 'usage', 'after'].includes(
        node.name.getText(),
      )
    )
      return;
    if (ts.isIdentifier(node)) {
      const { parent } = node;
      const isProperty =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node);
      const target =
        isProperty || isLocal(node) ? undefined : defined.get(node.text);
      if (target) visit(target);
      return;
    }
    if (ts.isRegularExpressionLiteral(node)) {
      const expression = new RegExp(
        node.text.slice(1, node.text.lastIndexOf('/')),
      );
      if (node.text.startsWith('/^--'))
        ALL_NAMES.filter((name) => expression.test(name)).forEach(add);
      node.text.match(/--[a-zA-Z][\w-]*/g)?.forEach((name) => {
        if (expression.test(name)) add(name);
      });
      return;
    }
    const text = ts.isTemplateExpression(node)
      ? node.head.text
      : ts.isStringLiteralLike(node)
        ? node.text
        : undefined;
    const flag = text?.match(/^(--[a-zA-Z][\w-]*)(?:=\S*)?$/)?.[1];
    if (flag && !isPassedOn(node)) add(flag);
    ts.forEachChild(node, visit);
  }

  const main = defined.get('runMegamonoCli');
  const [command] = path.split(' ');
  let start: ts.Statement | undefined;
  const find = (node: ts.Node): void => {
    if (
      ts.isIfStatement(node) &&
      node.expression.getText() === `command === '${command}'`
    )
      start = node.thenStatement;
    ts.forEachChild(node, find);
  };
  if (main) find(main);
  if (!start) throw new Error(`runMegamonoCli doesn't run ${command}.`);
  visit(start);
  return read;
}

const SOURCES = files.map((file) =>
  readFileSync(join(__dirname, file), 'utf8'),
);
/** Parsing takes most of the time, so every command shares the result. */
const PARSED = parse(SOURCES);
const RUN = PATHS.filter((path) => path && path !== 'help' && !isGroup(path));

/** Read by a function that commands share, but not an option of these. */
const NOT_THEIRS: Readonly<Partial<Record<CommandPath, readonly string[]>>> =
  (() => {
    // Only decides how to start Nx. The generator takes the option, or doesn't.
    const start = '--survey';
    // `add` refuses this for every command but `add app` and `add inference`.
    const source = '--local-packages';
    return {
      'add app': [start],
      // Nx takes --interactive for itself here, and nothing asks.
      'add library': [start, source, '--interactive'],
      // It always writes, so there's nothing for --yes to confirm.
      'add feature': [start, source, '--interactive', '--yes'],
      'add database': [start, source, '--skip-install'],
      'add integration': [start, source, '--interactive', '--skip-install'],
      'add <module>': [start, '--skip-install'],
      // It uses init's parser. These are refused, or change nothing.
      'add springbar': [
        start,
        source,
        '--interactive',
        '--playstack',
        '--playstack-api',
        '--playstack-packages',
        '--playstack-web',
        '--springbar',
      ],
      // The hosted commands share a parser. Only login takes an account.
      'auth status': ['--account'],
      'auth logout': ['--account'],
      'account list': ['--account'],
      'account use': ['--account'],
      generate: [start, '--dry-run'],
    };
  })();

/** What a command reads and its own help doesn't have. */
function undocumented(path: CommandPath, sources: readonly ts.SourceFile[]) {
  const names = new Set(
    commandHelp(path, COMMANDS).options.map(({ name }) => name),
  );
  return [...optionsReadBy(path, sources)]
    .filter((name) => !names.has(name))
    .sort();
}

describe('the options that each command reads', () => {
  it.each(RUN)('`megamono %s` has them in its own help', (path) => {
    // Equal, so an exception that's no longer needed fails too.
    expect(undocumented(path, PARSED)).toEqual(
      [...(NOT_THEIRS[path] ?? [])].sort(),
    );
  });

  it.each([
    // --submit is an option of `megamono feedback`.
    ['health', 'async function runHealth(', "args.includes('--submit')"],
    ['tidy', 'async function runTidy(', "optionValue(args, 0, '--submit')"],
    [
      'verify container',
      "if (kind === 'container') {",
      "args.some((arg) => arg.startsWith('--submit='))",
    ],
    [
      'add database',
      "if (target === 'database') {",
      "['--submit'].includes(args[1])",
    ],
    [
      'tidy',
      'async function runTidy(',
      "(() => { for (const flag of ['--submit']) if (args.includes(flag)) return true; return false; })()",
    ],
    [
      'health',
      'async function runHealth(',
      'args.some((arg) => LATER.includes(arg))',
      "const LATER = ['--submit'] as const;",
    ],
  ] as const)(
    'fails when `megamono %s` reads an option of another command',
    (path, place, code, constant?) => {
      const changed = SOURCES.map((source) => {
        const at = source.indexOf(place);
        if (at < 0) return source;
        const body = place.endsWith('{')
          ? at + place.length
          : source.indexOf('> {\n', at) + 3;
        return `${source.slice(0, body)}\nif (${code}) return { exitCode: 0 };${source.slice(body)}\n${constant ?? ''}`;
      });
      expect(changed).not.toEqual(SOURCES);
      const parsed = parse(changed);
      expect(undocumented(path, parsed)).toContain('--submit');
      for (const other of RUN)
        if (other !== path && other !== 'feedback')
          expect(undocumented(other, parsed), other).not.toContain('--submit');
    },
  );
});

/** Where the options that a command passes on are defined. */
const PLUGIN = join(__dirname, '../../../plugin/src');
const FORWARDED: Readonly<Partial<Record<CommandPath, string>>> = {
  init: 'generators/workspace-init',
  adopt: 'generators/workspace-init',
  'add app': 'generators/app',
  'add library': 'generators/library',
  'add feature': 'generators/feature',
  'add database': 'generators/database',
  'add integration': 'generators/playstack-integrate',
  'add <module>': 'generators/workspace-init',
  health: 'executors/check',
  tidy: 'generators/tidy',
  'verify runtime': 'executors/verify-runtime',
  'verify dependencies': 'executors/verify-workspace-dependencies',
  'verify container': 'executors/verify-container',
};

interface PluginSchema {
  readonly properties: Readonly<
    Record<
      string,
      {
        readonly type?: string;
        readonly default?: unknown;
        readonly enum?: readonly unknown[];
      }
    >
  >;
  readonly required?: readonly string[];
}
const takenBy = (path: CommandPath): PluginSchema =>
  FORWARDED[path]
    ? JSON.parse(
        readFileSync(join(PLUGIN, FORWARDED[path], 'schema.json'), 'utf8'),
      )
    : { properties: {} };
const propertyOf = (flag: string) =>
  flag
    .replace(/^--(no-)?/, '')
    .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** The options in a command's help that nothing takes. */
function untaken(path: CommandPath, names: readonly string[]) {
  const read = optionsReadBy(path, PARSED);
  const { properties } = takenBy(path);
  // Nx takes this one for itself.
  const byNx = path === 'tidy' ? ['--dry-run'] : [];
  return names.filter(
    (name) =>
      !read.has(name) && !byNx.includes(name) && !properties[propertyOf(name)],
  );
}

describe("the options in each command's help", () => {
  it.each(RUN)('are ones that `megamono %s` or the plugin takes', (path) => {
    const names = commandHelp(path, COMMANDS).options.map(({ name }) => name);
    expect(untaken(path, names)).toEqual([]);
    expect(untaken(path, [...names, '--new'])).toEqual(['--new']);
  });

  it.each(Object.keys(FORWARDED) as CommandPath[])(
    'are what the plugin says they are, for `megamono %s`',
    (path) => {
      const { properties, required = [] } = takenBy(path);
      for (const option of commandHelp(path, COMMANDS).options) {
        const key = propertyOf(option.name);
        if (!properties[key]) continue;
        const { type, default: value, enum: choices } = properties[key];
        if (type && option.type !== 'array')
          expect(option.type, option.name).toBe(type);
        if (choices)
          expect([...(option.choices ?? [])].sort(), option.name).toEqual(
            [...choices].sort(),
          );
        if (value !== undefined)
          expect(option.default, option.name).toBe(
            option.name.startsWith('--no-') ? !value : value,
          );
        // The name is required, but it's usually the first argument.
        if (option.name !== '--name')
          expect(option.required, option.name).toBe(required.includes(key));
      }
    },
  );
});

/**
 * The names that the code compares a command with, below `parent`. It finds the
 * names through `commandName` and `subcommandName`, so any other way to start a
 * command fails the test after this.
 */
function startedBelow(
  parent: string,
  sources: readonly ts.SourceFile[],
): Set<string> {
  const names = new Set<string>();
  const finds = (node: ts.Node): boolean =>
    ts.isCallExpression(node) &&
    (parent
      ? node.expression.getText() === 'subcommandName' &&
        node.arguments[0].getText() === `'${parent}'`
      : node.expression.getText() === 'commandName');
  const collect = (node: ts.Node, variables: readonly string[]): void => {
    if (
      ts.isBinaryExpression(node) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ].includes(node.operatorToken.kind) &&
      ts.isStringLiteral(node.right) &&
      (finds(node.left) || variables.includes(node.left.getText()))
    )
      names.add(node.right.text);
    ts.forEachChild(node, (child) => collect(child, variables));
  };
  for (const statement of sources.flatMap((source) => [...source.statements])) {
    if (!ts.isFunctionDeclaration(statement)) continue;
    const variables: string[] = [];
    const declared = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        finds(node.initializer)
      )
        variables.push(node.name.getText());
      ts.forEachChild(node, declared);
    };
    declared(statement);
    collect(statement, variables);
  }
  return names;
}

describe('the commands that the code starts', () => {
  const GROUPS = ['', ...PATHS.filter((path) => path && isGroup(path))];
  const below = (parent: string) =>
    commandHelp(parent, COMMANDS)
      .commands.map(({ name }) => name.split(' ').at(-1) as string)
      // Every other module is found in a list, which its help shows too.
      .filter((name) => name !== '<module>')
      .sort();
  const started = (parent: string, sources: readonly string[]) =>
    [...startedBelow(parent, parse(sources))].sort();

  it.each(GROUPS)('are the ones in the help of `megamono %s`', (parent) => {
    expect(started(parent, SOURCES)).toEqual(below(parent));
  });

  it.each([
    ['', "command === 'tidy'", "command === 'clean'"],
    ['add', "target === 'library'", "target === 'package'"],
    ['auth', "command === 'logout'", "command === 'leave'"],
    ['verify', "kind === 'container'", "kind === 'image'"],
  ])('fails when `megamono %s` starts another one', (parent, code, other) => {
    const changed = SOURCES.map((source) => source.replace(code, other));
    expect(changed).not.toEqual(SOURCES);
    expect(started(parent, changed)).not.toEqual(below(parent));
  });
});
