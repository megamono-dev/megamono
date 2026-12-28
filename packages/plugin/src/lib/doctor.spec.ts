// @vitest-environment node
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectReportsToMatch } from '../../tests/report-schema';
import { runDoctor, type DoctorOptions } from './doctor';
import type { WorkspaceProjects } from './doctor-graph';
import {
  doctorExitCode,
  renderDoctorReport,
  type DoctorReport,
} from './doctor-report.js';
import { startDocker } from './doctor-services';
import type { DoctorProject } from './doctor-types.js';

const SECRET = 'do-not-print-this-value';

type Files = Readonly<Record<string, string | object>>;
/** Shell that a fake program runs, or undefined to leave the program out. */
type Tools = Readonly<Record<string, string | undefined>>;

const temporary: string[] = [];
beforeEach(() => {
  // Developer machines have these. The fixtures say what's installed.
  for (const name of ['NVM_DIR', 'DOCKER_HOST', 'GOTOOLCHAIN'])
    vi.stubEnv(name, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of temporary.splice(0)) {
    chmodSync(root, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

function folder(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `megamono-doctor-${name}-`));
  temporary.push(root);
  return root;
}

function write(root: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
}

/** Put only these programs on PATH. */
function install(tools: Tools): string {
  const bin = folder('bin');
  for (const [name, body] of Object.entries(tools))
    if (body !== undefined)
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  vi.stubEnv('PATH', bin);
  return bin;
}

const project = (
  name: string,
  root: string,
  ...tags: string[]
): DoctorProject => ({ name, root, tags: ['type:app', ...tags], targets: {} });

const WEB = project('web', 'apps/web', 'platform:web');
const PHONE = project('phone', 'apps/phone', 'platform:apple');
const SYNC = project('acme-sync', 'apps/sync', 'platform:rust');
const API = project('api', 'apps/api', 'platform:php');
const EDGE = project('edge', 'apps/edge', 'platform:go');
const EMBED = project('embed', 'apps/embed', 'platform:python');
const ALL = [WEB, PHONE, SYNC, API, EDGE, EMBED];

const CONFIG = { version: 1, conventions: {} };
const REPOSITORY: Files = {
  'package.json': { name: 'acme', packageManager: 'pnpm@11.4.2' },
  'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
  'nx.json': {},
  '.nvmrc': '26.15.1\n',
  'megamono.json': CONFIG,
  'apps/phone/Package.swift':
    '// swift-tools-version: 6.0\nlet package = Package(name: "phone", platforms: [.iOS(.v26)])\n',
  'apps/sync/Cargo.toml':
    '[package]\nname = "acme-sync"\nrust-version = "1.90"\n',
  'apps/api/composer.json': { require: { php: '^8.4' } },
  'apps/edge/go.mod': 'module acme/edge\n\ngo 1.25.0\n',
  'apps/embed/pyproject.toml':
    '[project]\nname = "embed"\nrequires-python = ">=3.12"\n',
};

const DEVELOPER = '$DEVELOPER';
const TOOLS: Tools = {
  pnpm: 'echo 11.4.2',
  'xcode-select': `echo ${DEVELOPER}`,
  xcodebuild: 'echo "Xcode 26.1"; echo "Build version 17B55"',
  swift: 'echo "Apple Swift version 6.2 (swiftlang-6.2)"',
  cargo: 'echo "cargo 1.99.0 (abc 2026-01-01)"',
  rustc: 'echo "rustc 1.99.0 (abc 2026-01-01)"',
  php: 'echo "PHP 8.4.12 (cli)"',
  composer: 'echo "Composer version 2.9.0 2026-01-01"',
  go: 'echo "go version go1.27.3 darwin/arm64"',
  uv: '[ "$1" = --version ] && echo "uv 0.9.1 (abc)" || echo /usr/bin/python3',
};

interface Fixture extends Partial<DoctorOptions> {
  readonly files?: Files;
  readonly tools?: Tools;
  readonly projects?: readonly DoctorProject[];
  readonly dependencies?: WorkspaceProjects['dependencies'];
}

async function doctor({
  files = {},
  tools = {},
  projects = [],
  dependencies = {},
  ...options
}: Fixture = {}): Promise<DoctorReport & { text: string; root: string }> {
  const root = folder('workspace');
  write(root, { ...REPOSITORY, ...files });
  const developer = folder('xcode');
  write(developer, {
    'Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS.sdk/SDKSettings.json':
      { Version: '26.1' },
  });
  const all = { ...TOOLS, ...tools };
  install(
    Object.fromEntries(
      Object.entries(all).map(([name, body]) => [
        name,
        body?.replaceAll(DEVELOPER, developer),
      ]),
    ),
  );
  const report = await runDoctor({
    root,
    platform: 'darwin',
    node: 'v26.15.1',
    nodePath: '/usr/local/bin/node',
    loadProjects: () => Promise.resolve({ projects, dependencies }),
    ...options,
  });
  return { ...report, text: renderDoctorReport(report), root };
}

const ids = ({ results }: DoctorReport) => results.map(({ id }) => id);
const result = ({ results }: DoctorReport, id: string) =>
  results.find((entry) => entry.id === id);

describe('what doctor checks', () => {
  it('checks exactly the toolchains that the projects need', async () => {
    const report = await doctor({ projects: ALL });
    expect(ids(report)).toEqual([
      'node',
      'pnpm',
      'swift',
      'cargo',
      'rustc',
      'php',
      'composer',
      'go',
      'uv',
      'python:>=3.12',
    ]);
    expect(report.results.every(({ status }) => status === 'ok')).toBe(true);
    expect(report.text).toContain('Nothing needs fixing.');
    expect(doctorExitCode(report)).toBe(0);
  });

  it('stops checking Xcode when the Apple project goes', async () => {
    const xcode = {
      ...PHONE,
      root: 'apps/xcode',
    };
    const files = {
      'apps/xcode/Phone.xcodeproj/project.pbxproj':
        'IPHONEOS_DEPLOYMENT_TARGET = 18.0;\n',
    };
    const before = await doctor({ projects: [...ALL, xcode], files });
    expect(ids(before)).toEqual(expect.arrayContaining(['xcode', 'swift']));
    const after = await doctor({
      projects: ALL.filter((entry) => entry !== PHONE),
      files,
    });
    expect(ids(after)).not.toContain('xcode');
    expect(ids(after)).not.toContain('swift');
    expect(after.text).not.toMatch(/xcode|swift/i);
  });

  it('runs no toolchain that a JavaScript repository does not need', async () => {
    const ran = 'echo ran >&2; exit 1';
    const report = await doctor({
      projects: [WEB],
      tools: {
        cargo: ran,
        rustc: ran,
        php: ran,
        go: ran,
        uv: ran,
        docker: ran,
      },
    });
    expect(ids(report)).toEqual(['node', 'pnpm']);
  });

  it('limits everything to one project and its dependencies', async () => {
    const shared = { ...SYNC, name: 'shared', tags: ['platform:rust'] };
    const report = await doctor({
      projects: [...ALL, shared],
      dependencies: { web: ['shared'], shared: [], api: [] },
      project: 'web',
    });
    expect(ids(report)).toEqual(['node', 'pnpm', 'cargo', 'rustc']);
    expect(result(report, 'rustc')?.neededBy).toEqual(['shared']);
    expect(report.project).toBe('web');
  });

  it('says so when the project does not exist, and exits 2', async () => {
    const report = await doctor({ projects: ALL, project: 'nope' });
    expect(report.error?.message).toBe(
      "There's no project named nope. To list them, run: pnpm exec nx show projects",
    );
    expect(doctorExitCode(report)).toBe(2);
  });

  it("uses an installed plugin's checks, and never loads the repository's own", async () => {
    const check = (id: string, platform: string) =>
      `{ id: '${id}', platform: '${platform}', manifests: [], run: async (_, projects) => [{ id: '${id}', category: 'toolchain', status: 'ok', message: '${id} from the plugin', neededBy: projects.map(({ name }) => name) }] }`;
    const report = await doctor({
      projects: [SYNC, project('fast', 'apps/fast', 'platform:zig')],
      files: {
        'nx.json': { plugins: [{ plugin: '@acme/nx-zig' }, './tools/own.js'] },
        'node_modules/@acme/nx-zig/index.js': `exports.doctorChecks = [${check('zig', 'zig')}, ${check('rust', 'rust')}];`,
        'tools/own.js': `exports.doctorChecks = [${check('own', 'zig')}];`,
      },
    });
    expect(ids(report)).toEqual(['node', 'pnpm', 'rust', 'zig']);
    expect(result(report, 'zig')?.neededBy).toEqual(['fast']);
  });

  it('notes what this system cannot check instead of failing', async () => {
    const report = await doctor({
      projects: [PHONE],
      platform: 'linux',
      tools: { 'xcode-select': undefined, swift: undefined },
    });
    expect(report.text).toContain(
      'note     Xcode only runs on macOS, so it was not checked here. Building these needs a Mac: phone',
    );
    expect(doctorExitCode(report)).toBe(0);
  });

  it('finds projects by their files when their toolchain is missing', async () => {
    const report = await doctor({
      projects: [WEB],
      files: { 'nx.json': { plugins: ['@megamono/nx-cargo'] } },
      tools: {
        cargo: undefined,
        rustc: undefined,
        git: 'printf "apps/sync/Cargo.toml\\0"',
      },
    });
    expect(result(report, 'cargo')).toMatchObject({
      status: 'missing',
      neededBy: ['apps/sync'],
    });
  });

  it('uses project files, and says so, when Nx cannot list the projects', async () => {
    const report = await doctor({
      loadProjects: () => Promise.resolve(undefined),
      files: {
        'apps/edge/project.json': { name: 'edge', tags: ['platform:go'] },
        'apps/embed/package.json': {
          name: '@acme/embed',
          nx: { tags: ['platform:python'] },
        },
      },
      tools: {
        git: 'printf "apps/edge/project.json\\0apps/embed/package.json\\0"',
        go: undefined,
      },
    });
    expect(report.complete).toBe(false);
    expect(result(report, 'graph')).toMatchObject({
      status: 'warning',
      fix: { commands: ['pnpm exec nx show projects'] },
    });
    expect(result(report, 'go')?.neededBy).toEqual(['edge']);
    expect(result(report, 'uv')?.neededBy).toEqual(['@acme/embed']);
  });
});

describe('fixes', () => {
  it('gives the message and the fix for a missing uv, an old rustc and a missing env name', async () => {
    const report = await doctor({
      projects: ALL,
      tools: {
        uv: undefined,
        brew: 'exit 0',
        rustup: 'echo stable-aarch64-apple-darwin',
        rustc: 'echo "rustc 1.80.0 (abc 2024-01-01)"',
      },
      files: {
        'apps/api/env.contract.json': {
          files: ['.env.local'],
          variables: { DATABASE_URL: { required: true } },
        },
      },
    });
    expect(report.text).toBe(
      [
        'megamono doctor',
        '',
        '  ok       Node 26.15.1 (pinned 26.15.1)',
        '  ok       pnpm 11.4.2',
        '  ok       Swift 6.2',
        '  ok       cargo 1.99.0',
        '  version  rustc 1.80.0 < 1.90  needed by: acme-sync',
        '           → rustup update',
        '  ok       PHP 8.4.12',
        '  ok       Composer 2.9.0',
        '  ok       Go 1.27.3',
        '  missing  uv  needed by: embed',
        '           → brew install uv   (or: curl -LsSf https://astral.sh/uv/install.sh | sh)',
        '  missing  env  apps/api: DATABASE_URL',
        '           → add it to apps/api/.env.local (see env.contract.json)',
        '',
        '3 to fix. Run megamono doctor again when done.',
      ].join('\n'),
    );
    expect(doctorExitCode(report)).toBe(1);
  });

  it.each([
    ['nvm', '/home/me/.nvm/versions/node/v24.24.0/bin/node', 'nvm install'],
    [
      'fnm',
      '/home/me/.local/state/fnm_multishells/1/bin/node',
      'fnm use --install-if-missing',
    ],
    [
      'volta',
      '/home/me/.volta/tools/image/node/24.24.0/bin/node',
      'volta install node@26.15.1',
    ],
    [
      'mise',
      '/home/me/.local/share/mise/installs/node/24/bin/node',
      'mise use --global node@26.15.1',
    ],
    [
      'asdf',
      '/home/me/.asdf/installs/nodejs/24.24.0/bin/node',
      'asdf install nodejs 26.15.1 && asdf set --home nodejs 26.15.1',
    ],
  ])(
    'switches Node with %s when it runs from there',
    async (_, nodePath, fix) => {
      const report = await doctor({
        node: 'v24.24.0',
        nodePath,
        files: {
          'package.json': {
            packageManager: 'pnpm@11.4.2',
            engines: { node: '>=26' },
          },
        },
      });
      expect(result(report, 'node')).toMatchObject({
        status: 'wrong-version',
        message: 'Node 24.24.0, and package.json asks for >=26',
      });
      expect(result(report, 'node')?.fix?.commands.join(' && ')).toBe(fix);
    },
  );

  it.each([
    // Range, running Node, and the version to switch to.
    ['>=22 <24', 'v24.24.0', '22.24.0'],
    ['>=22 <24', 'v23.11.1', '22.24.0'],
    ['>=24.30 <25 || ^23', 'v23.11.1', '24.30.0'],
    ['>=23 <24', 'v24.24.0', undefined],
    ['>=23 <24', 'v23.11.1', undefined],
  ])(
    'suggests only a supported Node in %s when %s runs',
    async (range, running, target) => {
      const report = await doctor({
        node: running,
        files: {
          '.nvmrc': '',
          'package.json': {
            packageManager: 'pnpm@11.4.2',
            engines: { node: range },
          },
        },
      });
      const { fix, message, status } = result(report, 'node') ?? {};
      expect(status).not.toBe('ok');
      if (target) {
        expect(fix?.note).toBe(
          `Install Node ${target} from https://nodejs.org/en/download`,
        );
        if (status === 'warning')
          expect(message).toContain(`Use Node ${target}.`);
      } else {
        expect(fix).toEqual({
          commands: [],
          note: `engines.node in package.json (${range}) has no supported version. Change it, for example to >=22.`,
        });
        expect(message).not.toMatch(/Use Node/);
      }
    },
  );

  it('says so when the pin and engines.node rule each other out', async () => {
    const report = await doctor({
      files: {
        '.nvmrc': '24\n',
        'package.json': {
          packageManager: 'pnpm@11.4.2',
          engines: { node: '>=26' },
        },
      },
    });
    expect(result(report, 'node')).toMatchObject({
      status: 'warning',
      fix: {
        commands: [],
        note: 'engines.node in package.json asks for >=26. Change one of them.',
      },
    });
  });

  it('switches Node with nvm for Windows', async () => {
    const report = await doctor({
      platform: 'win32',
      node: 'v24.24.0',
      nodePath: 'C:\\Users\\me\\AppData\\Local\\nvm\\v24.24.0\\node.exe',
      files: {
        'package.json': {
          packageManager: 'pnpm@11.4.2',
          engines: { node: '>=26' },
        },
      },
    });
    // It doesn't read .nvmrc.
    expect(result(report, 'node')?.fix?.commands).toEqual([
      'nvm install 26.15.1',
      'nvm use 26.15.1',
    ]);
  });

  it('names no home folder when another copy of pnpm comes first', async () => {
    const bin = folder('home');
    vi.stubEnv('HOME', bin);
    const report = await doctor({
      tools: { pnpm: undefined },
      // Without this, pnpm can switch by itself.
      files: { '.npmrc': 'manage-package-manager-versions=false\n' },
    });
    expect(report.results).toBeDefined();
    write(bin, { 'package.json': {} });
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho 10.0.0\n', {
      mode: 0o755,
    });
    vi.stubEnv('PATH', bin);
    const { results } = await runDoctor({
      root: report.root,
      platform: 'darwin',
      node: 'v26.15.1',
      nodePath: '/usr/bin/node',
      loadProjects: () => Promise.resolve({ projects: [], dependencies: {} }),
    });
    const note = results.find(({ id }) => id === 'pnpm')?.fix?.note;
    expect(note).toBe(
      'If pnpm --version still says 10.0.0 afterwards, remove this copy: ~/pnpm',
    );
    expect(JSON.stringify(results)).not.toContain(bin);
  });

  it('names the download page when no version manager is there', async () => {
    const report = await doctor({
      node: 'v20.20.2',
      files: {
        '.nvmrc': '',
        'package.json': { packageManager: 'pnpm@11.4.2' },
      },
    });
    expect(result(report, 'node')).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('reached end of life'),
      fix: {
        commands: [],
        note: 'Install Node 26.15.1 from https://nodejs.org/en/download',
      },
    });
    expect(doctorExitCode(report)).toBe(0);
  });

  it.each([
    [
      'npm',
      '11.6.0',
      '10.9.0',
      { 'package-lock.json': '{}' },
      ['npm install --global npm@11.6.0'],
    ],
    [
      'pnpm',
      '11.4.2',
      '10.0.0',
      {
        'pnpm-lock.yaml': '',
        // Without this, pnpm can switch by itself.
        'pnpm-workspace.yaml': 'managePackageManagerVersions: false\n',
      },
      ['npm install --global pnpm@11.4.2'],
    ],
    [
      'yarn',
      '4.12.0',
      '1.22.22',
      { 'yarn.lock': '' },
      [
        'npm install --global corepack',
        'corepack enable',
        'corepack prepare yarn@4.12.0 --activate',
      ],
    ],
    [
      'bun',
      '2.0.0',
      '1.3.5',
      { 'bun.lock': '' },
      ['npm install --global bun@2.0.0'],
    ],
  ])(
    'switches %s to the version the repository names',
    async (name, wanted, active, lockfile, commands) => {
      const root = folder('manager');
      write(root, {
        'package.json': { packageManager: `${name}@${wanted}` },
        'nx.json': {},
        'megamono.json': CONFIG,
        ...lockfile,
      });
      install({ [name]: `echo ${active}` });
      const report = await runDoctor({
        root,
        platform: 'linux',
        node: 'v26.15.1',
        nodePath: '/usr/bin/node',
        loadProjects: () => Promise.resolve({ projects: [], dependencies: {} }),
      });
      expect(result(report, name)).toMatchObject({
        status: 'wrong-version',
        found: active,
        needed: wanted,
        fix: { commands },
      });
    },
  );

  it('prefers Corepack when it is there', async () => {
    const report = await doctor({
      tools: { pnpm: undefined, corepack: 'exit 0' },
    });
    expect(result(report, 'pnpm')).toMatchObject({
      status: 'missing',
      message: 'pnpm 11.4.2',
      fix: {
        commands: [
          'corepack enable',
          'corepack prepare pnpm@11.4.2 --activate',
        ],
      },
    });
  });

  it.each([
    'Network access disabled by the environment',
    // pnpm 12 downloads a second part by itself.
    'Network access is disabled by the environment, so the pnpm binary cannot be downloaded.',
  ])('only warns about a version yet to be downloaded: %s', async (output) => {
    const report = await doctor({
      tools: { pnpm: `echo "${output}" >&2; exit 1` },
    });
    expect(result(report, 'pnpm')).toMatchObject({
      status: 'warning',
      message:
        "pnpm 11.4.2 isn't downloaded yet. The first pnpm command here downloads it",
    });
    expect(doctorExitCode(report)).toBe(0);
  });

  it('installs the toolchain that rust-toolchain.toml names', async () => {
    const absent =
      'echo "error: toolchain \'1.95.0\' is not installed" >&2; exit 1';
    const report = await doctor({
      projects: [SYNC],
      files: {
        'apps/sync/rust-toolchain.toml': '[toolchain]\nchannel = "1.95.0"\n',
      },
      tools: { cargo: absent, rustc: absent, rustup: 'exit 0' },
    });
    expect(result(report, 'rustc:apps/sync')).toMatchObject({
      status: 'missing',
      message: 'Rust 1.95.0, which apps/sync/rust-toolchain.toml asks for',
      fix: { commands: ['rustup toolchain install 1.95.0'] },
    });
  });

  it('checks sccache only when megamono.json asks for it', async () => {
    const files = {
      'megamono.json': { ...CONFIG, worktrees: { rust: 'sccache' } },
    };
    const check = async (tools: Tools, asked = true) => {
      const report = await doctor({
        projects: [SYNC],
        tools,
        ...(asked ? { files } : {}),
      });
      expect(doctorExitCode(report)).toBe(0);
      return result(report, 'sccache');
    };
    expect(await check({}, false)).toBeUndefined();
    expect(await check({ sccache: 'echo "sccache 0.10.0"' })).toMatchObject({
      status: 'ok',
      category: 'cache',
      found: '0.10.0',
    });
    expect(await check({})).toMatchObject({
      status: 'warning',
      neededBy: ['acme-sync'],
      fix: { commands: [expect.stringMatching(/install sccache/)] },
    });
  });

  it('reads an inherited rust-version from the Cargo workspace', async () => {
    const report = await doctor({
      projects: [SYNC],
      files: {
        'Cargo.toml':
          '[workspace]\n[workspace.package]\nrust-version = "2.10"\n',
        'apps/sync/Cargo.toml':
          '[package]\nname = "acme-sync"\nrust-version.workspace = true\n',
      },
    });
    expect(result(report, 'rustc')).toMatchObject({
      status: 'wrong-version',
      needed: '2.10',
    });
  });

  it('compares the SDK with the deployment targets', async () => {
    const report = await doctor({
      projects: [PHONE],
      files: {
        'apps/phone/Package.swift':
          '// swift-tools-version: 7.0\nlet package = Package(name: "phone", platforms: [.iOS("27.0")])\n',
      },
    });
    expect(result(report, 'sdk:ios')).toMatchObject({
      status: 'wrong-version',
      found: '26.1',
      needed: '27.0',
    });
    expect(result(report, 'swift')).toMatchObject({
      status: 'wrong-version',
      message: 'Swift 6.2 < 7.0',
    });
  });

  it('never starts swift when no Xcode tools are selected', async () => {
    const report = await doctor({
      projects: [PHONE],
      tools: {
        'xcode-select': 'exit 2',
        swift: 'echo opened > "$0.ran"',
      },
    });
    expect(result(report, 'xcode')).toMatchObject({
      status: 'missing',
      fix: { commands: ['xcode-select --install'] },
    });
    expect(readdirSync(process.env.PATH ?? '')).not.toContain('swift.ran');
  });

  it('asks for a PHP version that every project accepts', async () => {
    const report = await doctor({
      projects: [API, { ...API, name: 'admin', root: 'apps/admin' }],
      platform: 'linux',
      files: {
        'apps/admin/composer.json': { require: { php: '~8.3.0|~8.4.0' } },
      },
      tools: { php: 'echo "PHP 8.2.1 (cli)"' },
    });
    expect(result(report, 'php')).toMatchObject({
      status: 'wrong-version',
      neededBy: ['api', 'admin'],
      fix: {
        commands: [
          '/bin/bash -c "$(curl -fsSL https://php.new/install/linux/8.4)"',
        ],
      },
    });
  });

  it('asks Herd for the PHP of a project that uses it', async () => {
    const herd = {
      ...API,
      targets: { serve: { options: { runtime: 'herd' } } },
    };
    const tools = {
      php: undefined,
      composer: undefined,
      herd: '[ "$1" = php ] && echo "PHP 8.2.29 (cli)" || echo "Herd 1.29.0"',
    };
    const report = await doctor({ projects: [herd], tools });
    expect(result(report, 'herd')?.status).toBe('ok');
    expect(result(report, 'php:api')).toMatchObject({
      status: 'wrong-version',
      fix: { commands: ['(cd apps/api && herd isolate 8.5)'] },
    });
    const windows = await doctor({
      projects: [herd],
      tools,
      platform: 'win32',
    });
    expect(result(windows, 'php:api')?.fix?.commands).toEqual([
      'cd apps/api',
      'herd isolate 8.5',
    ]);
    const linux = await doctor({ projects: [herd], tools, platform: 'linux' });
    expect(linux.notes.map(({ id }) => id)).toContain('herd');
    expect(doctorExitCode(linux)).toBe(0);
  });

  it('checks the Laravel CLI for Laravel Rust and Go apps only', async () => {
    const files = {
      'apps/sync/megamono-laravel.json': {
        flavor: 'rust',
        cliVersion: '1.4.0',
      },
    };
    const php = await doctor({ projects: [API], tools: { laravel: 'exit 1' } });
    expect(ids(php)).not.toContain('laravel:rust');
    const old = await doctor({
      projects: [SYNC],
      files,
      tools: { laravel: 'echo "Laravel CLI 1.2.0"' },
    });
    expect(result(old, 'laravel:rust')).toMatchObject({
      status: 'wrong-version',
      message: 'Laravel CLI 1.2.0 < 1.4.0',
    });
    const other = await doctor({
      projects: [SYNC],
      files,
      tools: { laravel: 'echo "Laravel Installer 5.1.0"' },
    });
    expect(result(other, 'laravel:rust')?.message).toBe(
      'The laravel command here is another program, not the Laravel CLI',
    );
  });

  it('tells a Go toolchain that Go fetches itself from one it cannot', async () => {
    const files = { 'apps/edge/go.mod': 'module acme/edge\n\ngo 1.99.0\n' };
    const fetches = await doctor({
      projects: [EDGE],
      files,
      tools: {
        go: 'case "$*" in version) echo "go version go1.27.3 linux/amd64";; *) echo auto; echo /none;; esac',
      },
    });
    expect(result(fetches, 'go:edge')).toMatchObject({
      status: 'warning',
      fix: { commands: ['go -C apps/edge version'] },
    });
    const stuck = await doctor({
      projects: [EDGE],
      files,
      platform: 'linux',
      tools: {
        go: 'case "$*" in version) echo "go version go1.27.3 linux/amd64";; *) echo local; echo /none;; esac',
      },
    });
    expect(result(stuck, 'go')).toMatchObject({
      status: 'wrong-version',
      message: 'Go 1.27.3 < 1.99.0',
    });
  });

  it('installs a Python that fits, and quotes the range', async () => {
    const report = await doctor({
      projects: [EMBED],
      tools: { uv: '[ "$1" = --version ] && echo "uv 0.9.1" || exit 2' },
    });
    expect(result(report, 'python:>=3.12')).toMatchObject({
      status: 'missing',
      fix: { commands: ["uv python install '>=3.12'"] },
    });
  });

  it('replaces the renamed NativePHP plugin', async () => {
    const report = await doctor({
      files: {
        'package.json': {
          packageManager: 'pnpm@11.4.2',
          devDependencies: { '@megamono/nx-phpnative': '0.1.0' },
        },
      },
    });
    expect(result(report, 'package:@megamono/nx-phpnative')).toMatchObject({
      status: 'warning',
      message: '@megamono/nx-phpnative was renamed to @megamono/nx-nativephp',
      fix: {
        commands: [
          'pnpm add --save-dev @megamono/nx-nativephp',
          'pnpm remove @megamono/nx-phpnative',
        ],
      },
    });
  });
});

describe('commands for each system', () => {
  const laravel = {
    'apps/sync/megamono-laravel.json': { flavor: 'rust', cliVersion: '1.4.0' },
  };
  const absent = {
    cargo: undefined,
    rustc: undefined,
    php: undefined,
    composer: undefined,
    go: undefined,
    uv: undefined,
    laravel: undefined,
  };
  const unix = {
    cargo: ["curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"],
    'laravel:rust': ['curl -fsSL https://laravel.com/install.sh | sh'],
    uv: ['curl -LsSf https://astral.sh/uv/install.sh | sh'],
  };
  const php = (system: string) => [
    `/bin/bash -c "$(curl -fsSL https://php.new/install/${system}/8.5)"`,
  ];

  it.each([
    ['darwin', { ...unix, php: php('mac') }],
    ['linux', { ...unix, php: php('linux') }],
    [
      'win32',
      {
        cargo: [],
        'laravel:rust': [
          'powershell -ExecutionPolicy Bypass -c "irm https://laravel.com/install.ps1 | iex"',
        ],
        uv: [
          'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"',
        ],
        php: [
          "Set-ExecutionPolicy Bypass -Scope Process -Force; [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor 3072; iex ((New-Object System.Net.WebClient).DownloadString('https://php.new/install/windows/8.5'))",
        ],
      },
    ],
    // Nobody documents a command for these, so doctor links to the page.
    ['freebsd', { cargo: unix.cargo, php: [], uv: [], 'laravel:rust': [] }],
  ] as const)('installs with what %s documents', async (platform, wanted) => {
    const report = await doctor({
      projects: ALL.filter((entry) => entry !== PHONE),
      files: laravel,
      tools: absent,
      platform,
    });
    for (const [id, commands] of Object.entries(wanted)) {
      const fix = result(report, id)?.fix;
      expect(fix?.commands, id).toEqual(commands);
      if (commands.length === 0) expect(fix?.note, id).toMatch(/https:\/\//);
    }
    // Go documents an installer and no command.
    expect(result(report, 'go')?.fix).toEqual({
      commands: [],
      note: 'Install it from https://go.dev/doc/install',
    });
  });

  it('uses quotes that every Windows shell reads', async () => {
    const files = { 'apps/edge/go.mod': 'module acme/edge\n\ngo 1.99.0\n' };
    const report = await doctor({
      projects: [
        { ...EDGE, root: 'apps/my edge' },
        { ...EDGE, name: 'odd', root: 'apps/$(odd)' },
        EMBED,
      ],
      files: {
        'apps/my edge/go.mod': files['apps/edge/go.mod'],
        'apps/$(odd)/go.mod': files['apps/edge/go.mod'],
      },
      platform: 'win32',
      tools: {
        go: 'case "$*" in version) echo "go version go1.27.3 windows/amd64";; *) echo auto; echo /none;; esac',
        uv: '[ "$1" = --version ] && echo "uv 0.9.1" || exit 2',
      },
    });
    expect(result(report, 'python:>=3.12')?.fix?.commands).toEqual([
      'uv python install ">=3.12"',
    ]);
    expect(result(report, 'go:edge')?.fix?.commands).toEqual([
      'go -C "apps/my edge" version',
    ]);
    // PowerShell would run this one, even inside quotes.
    expect(result(report, 'go:odd')?.fix).toEqual({
      commands: [],
      note: 'Run go version in that folder.',
    });
  });

  it('puts each command on its own line on Windows', async () => {
    const report = await doctor({
      platform: 'win32',
      tools: { pnpm: undefined, corepack: 'exit 0' },
    });
    // Windows PowerShell 5 has no &&.
    expect(report.text).not.toContain('&&');
    expect(report.text).toContain(
      '           → corepack enable\n           → corepack prepare pnpm@11.4.2 --activate',
    );
  });

  it('does not run a Python from the repository', async () => {
    const report = await doctor({
      projects: [EMBED],
      tools: {
        uv: 'case "$*" in --version) echo "uv 0.9.1";; *--system*) echo /usr/bin/python3;; *) exit 2;; esac',
      },
    });
    expect(result(report, 'python:>=3.12')?.status).toBe('ok');
  });

  it('does not run a Rust toolchain from the repository', async () => {
    const report = await doctor({
      projects: [SYNC],
      files: {
        'apps/sync/rust-toolchain.toml': '[toolchain]\npath = "tools/rust"\n',
      },
      tools: {
        cargo:
          'case "$PWD" in */apps/sync) echo ran > "$0.ran";; esac; echo "cargo 1.99.0"',
        rustc:
          'case "$PWD" in */apps/sync) echo ran > "$0.ran";; esac; echo "rustc 1.99.0"',
      },
    });
    expect(readdirSync(process.env.PATH ?? '').join()).not.toContain('.ran');
    expect(result(report, 'rustc:apps/sync')).toMatchObject({
      status: 'warning',
      message:
        "apps/sync/rust-toolchain.toml uses a toolchain in a folder, which doctor doesn't run, so its version wasn't checked",
    });
    expect(report.complete).toBe(false);
  });
});

describe('what doctor could not check', () => {
  const plugin = (run: string) => ({
    'nx.json': { plugins: ['@acme/nx-go'] },
    'node_modules/@acme/nx-go/index.js': `exports.doctorChecks = [{ id: 'go', platform: 'go', manifests: [], run: ${run} }];`,
  });

  it.each([
    ['never settles', '() => new Promise(() => {})'],
    ['returns nothing', 'async () => {}'],
    ['returns a broken result', "async () => [{ id: 'go' }, null]"],
    ['throws', "() => { throw new Error('no'); }"],
  ])('reports a plugin check that %s, and the rest', async (_, run) => {
    const report = await doctor({
      projects: [EDGE, EMBED],
      files: plugin(run),
      checkTimeout: 200,
    });
    expect(report.complete).toBe(false);
    expect(result(report, 'go')).toMatchObject({
      status: 'warning',
      message: expect.stringMatching(
        /^The go check (?:stopped before it finished|didn't finish within 1 second)$/,
      ),
      neededBy: ['edge'],
    });
    expect(result(report, 'uv')?.status).toBe('ok');
  });

  it.each([
    ['[package]\nname = "acme-sync\nrust-version = "1.90"\n', 'broken'],
    ['[package\nrust-version = "1.90"\n', 'broken'],
    ['[package]\nrust-version = "1.90\n', 'broken'],
    ['[package]\nname = "a"\nrust-version = 1.90\n', 'version'],
    ['[package]\nname = "a"\nrust-version = "new; touch pwned"\n', 'version'],
  ])('reports a Rust version it cannot read in %j', async (source, kind) => {
    const report = await doctor({
      projects: [SYNC],
      files: { 'apps/sync/Cargo.toml': source },
    });
    expect(result(report, 'rust-version:apps/sync/Cargo.toml')).toMatchObject({
      status: 'warning',
      neededBy: ['acme-sync'],
      message:
        kind === 'broken'
          ? "apps/sync/Cargo.toml isn't valid TOML, so the Rust version it needs wasn't checked"
          : "rust-version in apps/sync/Cargo.toml isn't a version, so it wasn't checked",
    });
    expect(result(report, 'rustc')?.status).toBe('ok');
    expect(report.complete).toBe(false);
  });

  it('reports a broken crate that Nx left out', async () => {
    const report = await doctor({
      projects: [SYNC],
      files: {
        'nx.json': { plugins: ['@megamono/nx-cargo'] },
        'crates/bad/Cargo.toml': '[package\nname = "bad"\n',
      },
      tools: {
        git: 'printf "apps/sync/Cargo.toml\\0crates/bad/Cargo.toml\\0"',
      },
    });
    expect(
      result(report, 'rust-version:crates/bad/Cargo.toml')?.neededBy,
    ).toEqual(['crates/bad']);
    expect(report.complete).toBe(false);
  });

  it('says so when megamono.json or a plugin check is broken', async () => {
    const report = await doctor({
      projects: [EDGE],
      files: {
        'megamono.json': `{ "version": 1, "${SECRET}`,
        'nx.json': { plugins: ['@acme/nx-go'] },
        'node_modules/@acme/nx-go/index.js':
          "exports.doctorChecks = [{ id: 'go', platform: 'go', manifests: [], run() { throw new Error('no'); } }];",
      },
    });
    expect(report.complete).toBe(false);
    expect(result(report, 'megamono.json')).toMatchObject({
      status: 'warning',
      fix: { commands: ['pnpm exec nx run megamono:check'] },
    });
    expect(result(report, 'go')?.message).toBe(
      'The go check stopped before it finished',
    );
    expect(report.text).not.toContain(SECRET);
    expect(doctorExitCode(report)).toBe(0);
  });

  it('keeps the step for nx.json that has no command', async () => {
    const report = await doctor({
      files: {
        'nx.json': {
          plugins: ['@megamono/nx-phpnative', '@megamono/nx-nativephp'],
        },
      },
    });
    expect(result(report, 'package:@megamono/nx-phpnative')?.fix?.note).toMatch(
      /^nx\.json already registers .* by hand\.$/,
    );
  });
});

describe('services and ports', () => {
  const services = (runner: string) => ({
    'megamono.json': {
      ...CONFIG,
      services: { runner, requirements: { postgres: '17', redis: '8' } },
    },
  });
  const docker = (version: string) =>
    `[ "$1" = context ] && echo unix:///var/run/docker.sock || { ${version}; }`;

  it('checks that Docker runs when it runs the services', async () => {
    const running = await doctor({
      files: services('none'),
      tools: { docker: docker('echo 29.1.0') },
    });
    expect(result(running, 'docker')).toMatchObject({
      status: 'ok',
      message: 'Docker 29.1.0 is running, for postgres, redis',
    });
    const stopped = await doctor({
      files: services('none'),
      platform: 'linux',
      // No address: this machine's own socket could be a link.
      tools: {
        docker: '[ "$1" = context ] || { echo "Cannot connect" >&2; exit 1; }',
      },
    });
    expect(result(stopped, 'docker')).toMatchObject({
      status: 'missing',
      fix: { commands: ['sudo systemctl start docker'] },
    });
    expect(ids(await doctor())).not.toContain('docker');
  });

  it.each([
    [
      'darwin',
      'unix:///Users/me/.docker/run/docker.sock',
      'docker desktop start',
    ],
    ['darwin', 'unix:///Users/me/.orbstack/run/docker.sock', 'orb start'],
    ['darwin', 'unix:///Users/me/.colima/default/docker.sock', 'colima start'],
    ['darwin', 'unix:///Users/me/.colima/docker.sock', 'colima start'],
    [
      'darwin',
      'unix:///Users/me/.colima/work/docker.sock',
      'colima start work',
    ],
    [
      'linux',
      'unix:///home/me/.config/colima/x86/docker.sock',
      'colima start x86',
    ],
    ['darwin', 'unix:///Users/me/.rd/docker.sock', 'rdctl start'],
    ['linux', 'unix:///home/me/.rd/docker.sock', 'rdctl start'],
    [
      'linux',
      'unix:///home/me/.docker/desktop/docker.sock',
      'systemctl --user start docker-desktop',
    ],
    [
      'linux',
      'unix:///run/user/1000/docker.sock',
      'systemctl --user start docker',
    ],
    [
      'win32',
      'npipe:////./pipe/dockerDesktopLinuxEngine',
      'docker desktop start',
    ],
    ['win32', 'npipe:////./pipe/docker_engine', 'docker desktop start'],
    // Something else, such as Podman.
    ['linux', 'unix:///run/user/1000/podman/podman.sock', undefined],
    ['darwin', 'unix:///Users/me/other/api.sock', undefined],
  ] as const)('starts Docker on %s at %s', async (platform, host, command) => {
    const report = await doctor({
      files: services('none'),
      platform,
      tools: {
        docker: `[ "$1" = context ] && echo ${host} || { echo "Cannot connect" >&2; exit 1; }`,
      },
    });
    const fix = result(report, 'docker')?.fix;
    expect(fix?.commands).toEqual(command ? [command] : []);
    if (!command) expect(fix?.note).toMatch(/^Start /);
    expect(JSON.stringify(report.results)).not.toContain('/me/');
  });

  it('knows what the usual address means on each system', () => {
    const notLinked = () => {
      throw new Error('EINVAL');
    };
    expect(
      startDocker('darwin', 'unix:///var/run/docker.sock', notLinked).commands,
    ).toEqual(['docker desktop start']);
    expect(
      startDocker('linux', 'unix:///var/run/docker.sock', notLinked).commands,
    ).toEqual(['sudo systemctl start docker']);
    expect(
      startDocker(
        'linux',
        'unix:///var/run/docker.sock',
        () => '/home/me/.docker/desktop/docker.sock',
      ).commands,
    ).toEqual(['systemctl --user start docker-desktop']);
  });

  it('follows the link that another app puts at the usual address', async () => {
    const link = join(folder('socket'), 'docker.sock');
    symlinkSync('/Users/me/.rd/docker.sock', link);
    const report = await doctor({
      files: services('none'),
      tools: {
        docker: `[ "$1" = context ] && echo unix://${link} || exit 1`,
      },
    });
    expect(result(report, 'docker')?.fix?.commands).toEqual(['rdctl start']);
  });

  it.each([
    ['darwin', 'https://docs.docker.com/desktop/setup/install/mac-install/'],
    ['win32', 'https://docs.docker.com/desktop/setup/install/windows-install/'],
    ['linux', 'https://docs.docker.com/engine/install/'],
  ] as const)('links to how Docker installs on %s', async (platform, page) => {
    const report = await doctor({
      files: services('none'),
      platform,
      tools: { docker: undefined, brew: 'exit 0' },
    });
    expect(result(report, 'docker')?.fix).toEqual({
      commands: [],
      note: `Install it from ${page}`,
    });
  });

  it('says how to see what has a port, on each system', async () => {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    const path = process.env.PATH;
    try {
      const command = async (platform: NodeJS.Platform) => {
        const report = await doctor({
          files: { 'megamono.json': { ...CONFIG, ports: { web: port } } },
          platform,
        });
        return result(report, `port:${port}`)?.fix?.commands[0] ?? '';
      };
      expect(await command('linux')).toBe(`ss -ltnp 'sport = :${port}'`);
      expect(await command('darwin')).toBe(
        `lsof -nP -iTCP:${port} -sTCP:LISTEN`,
      );
      expect(await command('win32')).toBe(
        `powershell -c "Get-NetTCPConnection -State Listen -LocalPort ${port}"`,
      );
      // Run this system's own, to see that it finds the server.
      const own = await command(process.platform);
      expect(
        execFileSync('/bin/sh', ['-c', own], {
          encoding: 'utf8',
          env: { PATH: `${path}:/usr/sbin:/sbin` },
        }),
      ).toContain(`127.0.0.1:${port}`);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it('does not contact Docker on another machine', async () => {
    const report = await doctor({
      files: services('none'),
      tools: {
        docker:
          '[ "$1" = context ] && echo ssh://me@build.example || echo contacted > "$0.ran"',
      },
    });
    expect(report.notes.map(({ id }) => id)).toContain('docker');
    expect(readdirSync(process.env.PATH ?? '')).not.toContain('docker.ran');
  });

  it('checks Springbar instead when it is the runner', async () => {
    const ready = await doctor({
      files: services('springbar'),
      tools: { springbar: `echo '{"status": "ready"}'`, docker: 'exit 1' },
    });
    expect(result(ready, 'springbar')?.status).toBe('ok');
    expect(ids(ready)).not.toContain('docker');
    const closed = await doctor({
      files: services('springbar'),
      tools: { springbar: 'echo "No session" >&2; exit 1' },
    });
    expect(result(closed, 'springbar')).toMatchObject({
      status: 'missing',
      fix: { commands: ['open -a Springbar'] },
    });
  });

  it('warns about a port that something else has', async () => {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    try {
      const report = await doctor({
        projects: [WEB],
        files: { 'megamono.json': { ...CONFIG, ports: { web: port } } },
      });
      expect(result(report, `port:${port}`)).toMatchObject({
        status: 'warning',
        neededBy: ['web'],
        fix: { commands: [`lsof -nP -iTCP:${port} -sTCP:LISTEN`] },
      });
      expect(doctorExitCode(report)).toBe(0);
    } finally {
      await new Promise((done) => server.close(done));
    }
    const free = await doctor({
      projects: [WEB],
      files: { 'megamono.json': { ...CONFIG, ports: { web: port } } },
    });
    expect(result(free, `port:${port}`)?.status).toBe('ok');
  });
});

describe('real machines', () => {
  it('stops a program that hangs, and carries on', async () => {
    const report = await doctor({
      projects: [EDGE, EMBED],
      tools: { go: 'while :; do :; done' },
      toolTimeout: 1_500,
    });
    expect(result(report, 'go')).toMatchObject({
      status: 'warning',
      message: "go didn't answer within 2 seconds, so its version isn't known",
    });
    expect(result(report, 'uv')?.status).toBe('ok');
    expect(doctorExitCode(report)).toBe(0);
  });

  it('reads the version after the warnings a program prints first', async () => {
    const report = await doctor({
      projects: [SYNC, API],
      tools: {
        pnpm: 'echo "WARN Unsupported engine 1.2.3 found" >&2; echo; echo 11.4.2',
        cargo: 'echo "warning: 0.0.1 is old" >&2; echo "cargo 1.99.0"',
        php: 'echo "Warning: Module 9.9.9 already loaded"; echo "PHP 8.4.1 (cli)"',
        composer:
          'printf "Deprecated: 1.1.1\\n\\033[32mComposer\\033[39m version \\033[33m2.9.0\\033[39m\\n"',
      },
    });
    expect(
      ['pnpm', 'cargo', 'php', 'composer'].map(
        (id) => result(report, id)?.found,
      ),
    ).toEqual(['11.4.2', '1.99.0', '8.4.1', '2.9.0']);
  });

  it('does not put text from a file into a command', async () => {
    const report = await doctor({
      projects: ALL,
      files: {
        'package.json': { packageManager: 'pnpm@11.4.2; touch pwned' },
        'apps/sync/rust-toolchain.toml':
          '[toolchain]\nchannel = "stable; touch pwned"\n',
        'apps/api/composer.json': { require: { php: '^9 $(touch pwned)' } },
        'apps/embed/pyproject.toml':
          '[project]\nrequires-python = ">=3\'; touch pwned"\n',
        '.nvmrc': '26; touch pwned\n',
      },
    });
    const commands = report.results.flatMap(({ fix }) => fix?.commands ?? []);
    expect(commands.join('\n')).not.toContain('pwned');
  });
});

describe('env names', () => {
  const contract = {
    variables: {
      SET: { required: true },
      EMPTY: { required: true, secret: true },
      ABSENT: { required: true },
      OPTIONAL: { required: false },
    },
  };

  it('never prints a value, in text, JSON or an error', async () => {
    const report = await doctor({
      projects: [WEB, API],
      files: {
        'apps/web/env.contract.json': contract,
        'apps/web/.env.local': `SET=${SECRET}\nEMPTY=\n${SECRET}\nOTHER="${SECRET}\nABSENT=${SECRET}"\n`,
        'apps/web/.env': `EMPTY=${SECRET}\n`,
        'apps/api/env.contract.json': `{ "variables": ${SECRET}`,
        'apps/api/.env': `SET=${SECRET}\n`,
      },
    });
    expect(result(report, 'env:apps/web')).toMatchObject({
      status: 'missing',
      names: ['EMPTY', 'ABSENT'],
      message: 'apps/web: EMPTY, ABSENT',
    });
    expect(result(report, 'env:apps/api')?.status).toBe('warning');
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });
});

describe('the report', () => {
  async function everything() {
    return doctor({
      projects: ALL,
      platform: 'linux',
      node: 'v24.24.0',
      tools: { uv: undefined, php: undefined, rustc: 'sleep 5' },
      toolTimeout: 1_000,
      files: {
        'apps/web/env.contract.json': { variables: { A: { required: true } } },
      },
    });
  }

  /** The rest: a renamed package, Docker, a port, and no project graph. */
  async function others() {
    return doctor({
      loadProjects: () => Promise.resolve(undefined),
      tools: { docker: 'exit 1' },
      files: {
        'package.json': {
          name: 'acme',
          packageManager: 'pnpm@11.4.2',
          devDependencies: { '@megamono/nx-phpnative': '0.1.0-next.1' },
        },
        'megamono.json': {
          ...CONFIG,
          ports: { web: 43999 },
          services: { runner: 'none', requirements: { postgres: '17' } },
          worktrees: { packages: 'global-store' },
        },
      },
    });
  }

  it('has the shape that the schema publishes', async () => {
    const reports = [
      await everything(),
      await others(),
      await doctor({ project: 'nope' }),
    ].map((printed) => ({ ...printed, text: undefined, root: undefined }));
    const matches = expectReportsToMatch('doctor-report.schema.json', reports);
    const [report] = reports;
    const results = [{ ...report.results[0], category: 'added-later' }];
    expect(matches(JSON.parse(JSON.stringify({ ...report, results })))).toBe(
      true,
    );
    // And it lists each category that a report can have.
    const { examples } = JSON.parse(
      readFileSync(
        join(__dirname, '../../schemas/doctor-report.schema.json'),
        'utf8',
      ),
    ).$defs.result.properties.category;
    const seen = new Set(
      reports.flatMap((each) => each.results.map(({ category }) => category)),
    );
    // The CLI reports missing dependencies itself, and its tests cover that.
    expect([...seen, 'dependencies'].sort()).toEqual([...examples].sort());
  });

  it('says the same thing in text and JSON', async () => {
    const report = await everything();
    const lines = report.text.split('\n');
    const labels = {
      ok: 'ok',
      missing: 'missing',
      'wrong-version': 'version',
      warning: 'warning',
    };
    const printed = lines.filter((line) => /^ {2}\S/.test(line));
    expect(printed).toHaveLength(report.results.length + report.notes.length);
    report.results.forEach(({ status, message, fix }, index) => {
      expect(printed[index]).toContain(labels[status]);
      expect(printed[index]).toContain(message);
      for (const command of fix?.commands ?? [])
        expect(report.text).toContain(command);
      if (fix?.note) expect(report.text).toContain(fix.note);
    });
    for (const { message } of report.notes)
      expect(report.text).toContain(message);
    expect(lines.at(-1)).toBe(
      `${report.summary.toFix} to fix. Run megamono doctor again when done.`,
    );
    expect(report.summary.toFix).toBe(
      report.summary.missing + report.summary.wrongVersion,
    );
  });
});

describe('writing nothing', () => {
  function snapshot(root: string): string[] {
    return readdirSync(root, { recursive: true, encoding: 'utf8' })
      .sort()
      .map((path) => {
        const { mode, mtimeMs, size } = statSync(join(root, path));
        return `${path} ${mode} ${mtimeMs} ${size}`;
      });
  }

  it('leaves the files and Git as they were', async () => {
    const root = folder('git');
    write(root, REPOSITORY);
    const git = (...args: string[]) =>
      execFileSync('/usr/bin/env', ['git', '-C', root, ...args], {
        encoding: 'utf8',
      });
    git('init', '-q');
    git('add', '-A');
    const before = snapshot(root);
    install({ ...TOOLS, git: undefined });
    await runDoctor({
      root,
      platform: 'linux',
      loadProjects: () => Promise.resolve({ projects: ALL, dependencies: {} }),
    });
    expect(snapshot(root)).toEqual(before);
  });
});
