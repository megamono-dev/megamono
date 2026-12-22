import { parseJson } from '@nx/devkit';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import matter = require('gray-matter');
import ignore = require('ignore');
import type { Diagnostic, DiagnosticFile } from './diagnostics';
import { readArtifactRegistryFromDisk } from './managed-artifacts';

export interface AgentSkillDirectory {
  readonly path: string;
  /** The tool also reads this directory inside projects, not only at the root. */
  readonly nested: boolean;
}

export interface AgentTool {
  readonly name: string;
  readonly skillDirectories: readonly AgentSkillDirectory[];
}

const atRoot = (path: string): AgentSkillDirectory => ({ path, nested: false });
const atAnyDepth = (path: string): AgentSkillDirectory => ({
  path,
  nested: true,
});

/**
 * Where each agent tool reads project skills: the discovery table in
 * docs/specs/megamono/20-agent-instructions.md. This is the only copy in code.
 * agent-discovery.spec.ts compares every row with the spec and with an excerpt
 * from the tool's own documentation.
 */
export const AGENT_TOOLS: readonly AgentTool[] = [
  { name: 'Codex', skillDirectories: [atRoot('.agents/skills')] },
  { name: 'Claude Code', skillDirectories: [atRoot('.claude/skills')] },
  {
    name: 'Grok Build',
    skillDirectories: [
      atAnyDepth('.agents/skills'),
      atAnyDepth('.cursor/skills'),
      atRoot('.claude/skills'),
      atRoot('.codex/skills'),
      atRoot('.grok/skills'),
    ],
  },
  {
    name: 'OpenCode',
    skillDirectories: [
      atAnyDepth('.opencode/skills'),
      atAnyDepth('.claude/skills'),
      atAnyDepth('.agents/skills'),
    ],
  },
  {
    name: 'Gemini CLI',
    skillDirectories: [atRoot('.gemini/skills'), atRoot('.agents/skills')],
  },
  {
    name: 'GitHub Copilot',
    skillDirectories: [
      atRoot('.github/skills'),
      atRoot('.claude/skills'),
      atRoot('.agents/skills'),
    ],
  },
];

const SHARED_SKILLS = '.agents/skills';
const GEMINI_SETTINGS = '.gemini/settings.json';
const NX_AGENT_SETUP = 'nx configure-ai-agents';

/**
 * Skills `nx configure-ai-agents` writes, from generated/ in
 * https://github.com/nrwl/nx-ai-agents-config, checked 2026-12-22. Older Nx
 * releases also wrote them to .cursor/skills and .gemini/skills.
 */
const NX_SKILLS: ReadonlySet<string> = new Set([
  'link-workspace-packages',
  'monitor-ci',
  'nx-cloud-api',
  'nx-cloud-cache-investigator',
  'nx-cloud-ci-failure-review',
  'nx-generate',
  'nx-import',
  'nx-plugins',
  'nx-run-tasks',
  'nx-workspace',
]);
const NX_SKILL_DIRECTORIES: ReadonlySet<string> = new Set([
  '.agents/skills',
  '.cursor/skills',
  '.gemini/skills',
  '.github/skills',
  '.opencode/skills',
]);

export type AgentDiscoveryCode =
  'skill-duplicate-copy' | 'skill-duplicate-name' | 'agents-gemini-context';

/** Always names its files, so a fix or a report never has to parse the message. */
export interface AgentDiscoveryFinding extends Diagnostic {
  readonly code: AgentDiscoveryCode;
  readonly path: string;
  readonly files: readonly DiagnosticFile[];
}

const MAX_SKILL_DEPTH = 6;
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([
  'DerivedData',
  'Pods',
  'bower_components',
  'coverage',
  'dist',
  'node_modules',
  'target',
  'tmp',
  'vendor',
]);
/** Written by the operating system or an earlier Megamono, not skill content. */
const NOT_CONTENT: ReadonlySet<string> = new Set([
  '.DS_Store',
  '.megamono-skill.json',
  'Thumbs.db',
  'desktop.ini',
]);

interface InstalledSkill {
  readonly name: string;
  /** Workspace-relative real path of SKILL.md. */
  readonly path: string;
  /** Skill directories it was found through, first match first. */
  readonly foundIn: { readonly base: string; readonly directory: string }[];
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Missing files, broken links, link loops and unreadable files all give undefined. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

class Workspace {
  private constructor(private readonly root: string) {}

  static open(root: string): Workspace | undefined {
    const real = attempt(() => realpathSync.native(root));
    return real ? new Workspace(real) : undefined;
  }

  absolute(path: string): string {
    return join(this.root, path);
  }

  /**
   * The real path of something in the workspace, relative to its root. The
   * native lookup also settles letter case on case-insensitive file systems.
   * A link that leaves the workspace gives undefined, so nothing outside is read.
   */
  realPath(path: string): string | undefined {
    const real = attempt(() => realpathSync.native(this.absolute(path)));
    if (!real) return undefined;
    const inside = relative(this.root, real);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      return undefined;
    return inside.split(sep).join('/');
  }

  isDirectory(path: string): boolean {
    return (
      this.realPath(path) !== undefined &&
      attempt(() => statSync(this.absolute(path)).isDirectory()) === true
    );
  }

  entries(path: string) {
    return (
      attempt(() =>
        readdirSync(this.absolute(path), { withFileTypes: true }),
      )?.sort((left, right) => compare(left.name, right.name)) ?? []
    );
  }

  /**
   * Follows links to a file. Git on Windows can check a link out as a plain
   * file that holds the target path, so that form is followed too.
   */
  file(path: string): { path: string; content: Buffer } | undefined {
    const seen = new Set<string>();
    let next: string | undefined = path;
    while (next !== undefined) {
      const real = this.realPath(next);
      if (real === undefined || seen.has(real)) return undefined;
      seen.add(real);
      const content = attempt(() => readFileSync(this.absolute(real)));
      if (!content) return undefined;
      const target = this.linkTarget(real, content);
      if (target === undefined) return { path: real, content };
      next = target;
    }
    return undefined;
  }

  private linkTarget(path: string, content: Buffer): string | undefined {
    if (content.length > 1024) return undefined;
    const target = content.toString('utf8');
    if (!/^\.{0,2}[^\r\n\0]*\/[^\r\n\0]+$/.test(target) || isAbsolute(target))
      return undefined;
    const resolved = relative(
      this.root,
      resolve(dirname(this.absolute(path)), target),
    );
    const real = this.realPath(resolved);
    return real !== undefined &&
      attempt(() => statSync(this.absolute(real)).isFile())
      ? real
      : undefined;
  }
}

function joinPath(base: string, path: string): string {
  return base ? `${base}/${path}` : path;
}

function skillDirectories(): readonly AgentSkillDirectory[] {
  const nested = new Map<string, boolean>();
  for (const { path, nested: anyDepth } of AGENT_TOOLS.flatMap(
    (tool) => tool.skillDirectories,
  ))
    nested.set(path, anyDepth || nested.get(path) === true);
  return [...nested]
    .map(([path, anyDepth]) => ({ path, nested: anyDepth }))
    .sort((left, right) => compare(left.path, right.path));
}

/** Every folder that may hold project-level skill directories, root first. */
function projectFolders(workspace: Workspace): string[] {
  const folders: string[] = [];
  type Rule = { folder: string; matcher: ReturnType<typeof ignore> };
  const visit = (folder: string, inherited: readonly Rule[]) => {
    const entries = workspace.entries(folder);
    // Another checkout, such as a Git worktree or submodule, has its own skills.
    if (folder && entries.some(({ name }) => name === '.git')) return;
    folders.push(folder);
    const source = entries.some(
      (entry) => entry.isFile() && entry.name === '.gitignore',
    )
      ? workspace.file(joinPath(folder, '.gitignore'))
      : undefined;
    const rules = source
      ? [
          ...inherited,
          { folder, matcher: ignore().add(source.content.toString('utf8')) },
        ]
      : inherited;
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.name.startsWith('.') ||
        SKIPPED_DIRECTORIES.has(entry.name)
      )
        continue;
      const path = joinPath(folder, entry.name);
      let ignored = false;
      for (const rule of rules) {
        const result = rule.matcher.test(
          `${rule.folder ? path.slice(rule.folder.length + 1) : path}/`,
        );
        if (result.ignored) ignored = true;
        if (result.unignored) ignored = false;
      }
      if (!ignored) visit(path, rules);
    }
  };
  visit('', []);
  return folders;
}

function skillName(directoryName: string, content: Buffer): string {
  // Options turn off gray-matter's cache, which hides a repeated parse error.
  const name = attempt(() => matter(content.toString('utf8'), {}).data.name);
  return typeof name === 'string' && name.trim() ? name.trim() : directoryName;
}

function findSkills(workspace: Workspace): InstalledSkill[] {
  const skills = new Map<string, InstalledSkill>();
  const directories = skillDirectories();
  for (const base of projectFolders(workspace)) {
    const present = new Set(
      workspace.entries(base).map(({ name }) => name.toLowerCase()),
    );
    for (const { path: directory, nested } of directories) {
      if ((base && !nested) || !present.has(directory.split('/')[0])) continue;
      const root = joinPath(base, directory);
      if (!workspace.isDirectory(root)) continue;
      const seen = new Set<string>();
      const visit = (path: string, depth: number) => {
        const real = workspace.realPath(path);
        if (real === undefined || seen.has(real)) return;
        seen.add(real);
        const entries = workspace.entries(path);
        if (depth > 0 && entries.some(({ name }) => name === 'SKILL.md')) {
          const file = workspace.file(`${path}/SKILL.md`);
          if (!file) return;
          const known = skills.get(file.path);
          if (known) known.foundIn.push({ base, directory });
          else
            skills.set(file.path, {
              name: skillName(
                path.slice(path.lastIndexOf('/') + 1),
                file.content,
              ),
              path: file.path,
              foundIn: [{ base, directory }],
            });
          return;
        }
        if (depth === MAX_SKILL_DEPTH) return;
        for (const { name } of entries) {
          if (name.startsWith('.') || name === 'node_modules') continue;
          const child = `${path}/${name}`;
          if (workspace.isDirectory(child)) visit(child, depth + 1);
        }
      };
      visit(root, 0);
    }
  }
  return [...skills.values()].sort((left, right) =>
    compare(left.path, right.path),
  );
}

/** Hashes each file in a skill. Line endings don't count as a difference. */
function skillContent(
  workspace: Workspace,
  skill: InstalledSkill,
): ReadonlyMap<string, string> {
  const files = new Map<string, string>();
  const seen = new Set<string>();
  const root = dirname(skill.path);
  const visit = (directory: string) => {
    const real = workspace.realPath(directory);
    if (real === undefined || seen.has(real)) return;
    seen.add(real);
    for (const { name } of workspace.entries(directory)) {
      if (NOT_CONTENT.has(name)) continue;
      const path = `${directory}/${name}`;
      if (workspace.isDirectory(path)) {
        visit(path);
        continue;
      }
      const content = workspace.file(path)?.content;
      files.set(
        path.slice(root.length + 1),
        content
          ? createHash('sha256')
              .update(
                content.includes(0)
                  ? content
                  : content.toString('utf8').replace(/\r\n/g, '\n'),
              )
              .digest('hex')
          : 'unreadable',
      );
    }
  };
  visit(root);
  return files;
}

function differingFiles(
  contents: readonly ReadonlyMap<string, string>[],
): string[] {
  return [...new Set(contents.flatMap((files) => [...files.keys()]))]
    .filter(
      (path) => new Set(contents.map((files) => files.get(path))).size > 1,
    )
    .sort(compare);
}

/** Real paths of the skill files Megamono manages and the team hasn't ejected. */
function managedSkillPaths(workspace: Workspace, root: string): Set<string> {
  const managed = new Set<string>();
  const artifacts = (
    attempt(() => readArtifactRegistryFromDisk(root))?.artifacts ?? []
  ).filter(({ id }) => id.startsWith('skill.'));
  const add = (directory: string) => {
    const file = workspace.file(`${directory}/SKILL.md`);
    if (file) managed.add(file.path);
  };
  for (const { target, state } of artifacts)
    if (state !== 'ejected') add(target);
  // Workspaces from before the registry record ownership beside each skill.
  const registered = new Set(artifacts.map(({ target }) => target));
  for (const { name } of workspace.entries(SHARED_SKILLS)) {
    const directory = `${SHARED_SKILLS}/${name}`;
    if (
      !registered.has(directory) &&
      workspace.file(`${directory}/.megamono-skill.json`)
    )
      add(directory);
  }
  return managed;
}

/**
 * Groups same-named skills that an agent can see together. Tools read from the
 * working directory up to the root, so a skill in one project and a skill in a
 * sibling project never meet unless a shared parent has one too.
 */
function groupVisibleTogether(
  skills: readonly InstalledSkill[],
): InstalledSkill[][] {
  const contains = (outer: string, inner: string) =>
    outer === '' || inner === outer || inner.startsWith(`${outer}/`);
  const meet = (left: InstalledSkill, right: InstalledSkill) =>
    left.foundIn.some(({ base: a }) =>
      right.foundIn.some(({ base: b }) => contains(a, b) || contains(b, a)),
    );
  const remaining = new Set(skills);
  const groups: InstalledSkill[][] = [];
  for (const first of skills) {
    if (!remaining.delete(first)) continue;
    const group = [first];
    for (const member of group)
      for (const candidate of [...remaining])
        if (meet(member, candidate)) {
          remaining.delete(candidate);
          group.push(candidate);
        }
    groups.push(group.sort((left, right) => compare(left.path, right.path)));
  }
  return groups;
}

function listFiles(files: readonly DiagnosticFile[]): string {
  const writers = new Set(files.map(({ writtenBy }) => writtenBy));
  const [writer] = writers;
  if (writers.size === 1 && writer)
    return `${files.map(({ path }) => path).join(', ')} (all written by ${writer})`;
  return files
    .map(({ path, writtenBy }) =>
      writtenBy ? `${path} (written by ${writtenBy})` : path,
    )
    .join(', ');
}

/** Skills with one name and more than one file, across every tool's directories. */
export function findDuplicateSkills(
  workspaceRoot: string,
): AgentDiscoveryFinding[] {
  const workspace = Workspace.open(workspaceRoot);
  if (!workspace) return [];
  const byName = new Map<string, InstalledSkill[]>();
  for (const skill of findSkills(workspace))
    byName.set(skill.name, [...(byName.get(skill.name) ?? []), skill]);
  const groups = [...byName.values()]
    .flatMap(groupVisibleTogether)
    .filter((group) => group.length > 1);
  if (groups.length === 0) return [];
  const managed = managedSkillPaths(workspace, workspaceRoot);
  return groups
    .sort(([left], [right]) => compare(left.name, right.name))
    .map((group) => {
      const { name } = group[0];
      const files = group.map((skill): DiagnosticFile => {
        const writtenBy = managed.has(skill.path)
          ? 'Megamono'
          : NX_SKILLS.has(name) &&
              skill.foundIn.some(({ directory }) =>
                NX_SKILL_DIRECTORIES.has(directory),
              )
            ? NX_AGENT_SETUP
            : undefined;
        return { path: skill.path, ...(writtenBy ? { writtenBy } : {}) };
      });
      const listed = listFiles(files);
      // Claude Code reads only .claude/skills, so that copy can't simply go.
      const claude = files.some(({ path }) =>
        `/${path}`.includes('/.claude/skills/'),
      )
        ? ' Claude Code reads only .claude/skills, so replace a copy there with a link instead of deleting it.'
        : '';
      const different = differingFiles(
        group.map((skill) => skillContent(workspace, skill)),
      );
      const path = (
        files.find((file) => !file.path.startsWith(`${SHARED_SKILLS}/`)) ??
        files[1]
      ).path;
      if (different.length === 0)
        return {
          severity: 'warning',
          code: 'skill-duplicate-copy',
          path,
          files,
          message: `Skill "${name}" has ${files.length} identical copies: ${listed}. A change to one won't reach the others. Keep one, in ${SHARED_SKILLS} if you can, and delete the rest.${claude}`,
        };
      const involvesManaged = group.some((skill) => managed.has(skill.path));
      return {
        severity: involvesManaged ? 'error' : 'warning',
        code: 'skill-duplicate-name',
        path,
        files,
        message: `Skill "${name}" has ${files.length} copies that don't all match: ${listed}. They differ in ${different.slice(0, 3).join(', ')}${different.length > 3 ? ` and ${different.length - 3} more` : ''}, so agents may follow different instructions. ${
          involvesManaged
            ? `Rename or delete the copies Megamono didn't write.${claude}`
            : `Keep the copy you want, in ${SHARED_SKILLS} if you can, then rename or delete the others.${claude}`
        }`,
      };
    });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function fileNames(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter(
    (name): name is string => typeof name === 'string' && name.trim() !== '',
  );
}

/** Gemini CLI reads AGENTS.md only when its settings name the file. */
export function findGeminiContext(
  workspaceRoot: string,
): AgentDiscoveryFinding[] {
  const source = Workspace.open(workspaceRoot)?.file(GEMINI_SETTINGS);
  if (!source) return [];
  const finding = (
    message: string,
    writtenBy?: string,
  ): AgentDiscoveryFinding[] => [
    {
      severity: 'warning',
      code: 'agents-gemini-context',
      path: GEMINI_SETTINGS,
      files: [{ path: GEMINI_SETTINGS, ...(writtenBy ? { writtenBy } : {}) }],
      message,
    },
  ];
  const parsed = attempt(() => ({
    settings: record(
      parseJson(source.content.toString('utf8').replace(/^\uFEFF/, '') || '{}'),
    ),
  }));
  if (!parsed)
    return finding(
      `This file isn't valid JSON, so Megamono can't tell whether Gemini CLI reads AGENTS.md. Fix the file, then run the check again.`,
    );
  const { settings } = parsed;
  const names = fileNames(record(settings.context).fileName);
  if (names.some((name) => name.replace(/^\.\//, '') === 'AGENTS.md'))
    return [];
  // Gemini CLI reads GEMINI.md when no name is set.
  const suggested = JSON.stringify([
    'AGENTS.md',
    ...(names.length ? names : ['GEMINI.md']),
  ]);
  const fix = `Set "context": { "fileName": ${suggested} } in this file.`;
  // Gemini CLI 0.24.0 stopped reading the old top-level key.
  if (
    names.length === 0 &&
    fileNames(settings.contextFileName).includes('AGENTS.md')
  )
    return finding(
      `Gemini CLI won't read AGENTS.md. This file names it in "contextFileName" (the key \`${NX_AGENT_SETUP}\` writes), which Gemini CLI has ignored since 0.24.0. ${fix}`,
      NX_AGENT_SETUP,
    );
  return finding(
    `Gemini CLI won't read AGENTS.md, because its context file names don't include it. ${fix}`,
  );
}

/**
 * Everything `megamono:check` and the init survey report about agent tools.
 * Reads the workspace only and changes nothing.
 */
export function inspectAgentDiscovery(
  workspaceRoot: string,
): AgentDiscoveryFinding[] {
  return [
    ...findDuplicateSkills(workspaceRoot),
    ...findGeminiContext(workspaceRoot),
  ];
}
