import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ExecutorContext } from '@nx/devkit';
import { phpEnvironment } from '../lib/task-environment';
import command, { type CommandOptions } from './command';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

// The libraries Nx itself reads env files with.
const nx = createRequire(require.resolve('nx/package.json'));
const { config } = nx('dotenv');
const { expand } = nx('dotenv-expand');

type Env = Record<string, string | undefined>;
const DEVELOPMENT = {
  '.env': 'ROOT_TOKEN=from-root\n',
  'apps/api/.env':
    'APP_ENV=local\nDB_CONNECTION=sqlite\nDB_DATABASE=/data/dev.sqlite\nDB_URL=\n',
};

describe('the environment a PHP command gets from Nx', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'megamono-php-environment-'));
    await mkdir(join(root, 'apps/api'), { recursive: true });
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child as ReturnType<typeof spawn>;
    });
  });
  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  /** What Nx puts in a task's environment. Before 22.7 it read file by file. */
  async function nxEnvironment(
    files: Record<string, string>,
    shell: Env = {},
    { app = 'apps/api', target = 'test', together = true } = {},
  ): Promise<Env> {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    const env: Env = { ...shell, NX_LOAD_DOT_ENV_FILES: 'true' };
    const names = [target, ''].flatMap((name) =>
      name
        ? [`.env.${name}.local`, `.env.${name}`, `.${name}.env`]
        : ['.env.local', '.local.env', '.env'],
    );
    const paths = [
      ...new Set([app, '.'].flatMap((at) => names.map((f) => join(at, f)))),
    ].map((path) => join(root, path));
    for (const path of together ? [paths] : paths)
      expand({ ...config({ path, processEnv: env }), processEnv: env });
    return env;
  }

  /** Runs the target and returns what the command was started with. */
  async function run(
    env: Env,
    options: Partial<CommandOptions> = {},
    targetName = 'test',
    configurationName?: string,
  ): Promise<Env> {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const app = options.root ?? 'apps/api';
    await command(
      { root: app, tool: 'php', args: ['artisan', 'test'], ...options },
      {
        root,
        projectName: 'api',
        targetName,
        configurationName,
        projectsConfigurations: {
          version: 2,
          projects: { api: { root: app } },
        },
      } as unknown as ExecutorContext,
    );
    const started = vi.mocked(spawn).mock.lastCall?.[2].env as Env | undefined;
    return started ?? process.env;
  }
  const serve = { args: ['artisan', 'serve'] };

  it('keeps every development value out of tests', async () => {
    const env = await nxEnvironment({
      ...DEVELOPMENT,
      '.env.local': 'CACHE_STORE=redis\n',
      '.local.env': 'QUEUE_CONNECTION=redis\n',
      'apps/api/.env.local': 'MAIL_MAILER=smtp\n',
      'apps/api/.local.env': 'SESSION_DRIVER=redis\n',
    });
    expect(env).toMatchObject({
      APP_ENV: 'local',
      DB_DATABASE: '/data/dev.sqlite',
      MAIL_MAILER: 'smtp',
    });
    const seen = await run(env);
    for (const name of [
      'APP_ENV',
      'DB_CONNECTION',
      'DB_DATABASE',
      'DB_URL',
      'ROOT_TOKEN',
      'CACHE_STORE',
      'QUEUE_CONNECTION',
      'MAIL_MAILER',
      'SESSION_DRIVER',
    ])
      expect(seen, name).not.toHaveProperty(name);
    expect(seen.PATH).toBe(process.env.PATH);
  });

  it.each([
    ['herd', { runtime: 'herd' }],
    ['herd named directly', { tool: 'herd', args: ['php', 'artisan', 'test'] }],
    ['pest', { args: ['vendor/bin/pest'] }],
    ['phpunit', { args: ['-d', 'memory_limit=1G', './vendor/bin/phpunit'] }],
    ['dusk', { args: ['artisan', 'dusk'] }],
    ['a Composer script', { tool: 'composer', args: ['run', 'test:unit'] }],
    ['--env=testing', { args: ['artisan', 'migrate:fresh', '--env=testing'] }],
    ['--env testing', { args: ['artisan', 'db:wipe', '--env', 'testing'] }],
  ] as [string, Partial<CommandOptions>][])(
    'treats %s as a test in a target with any name',
    async (_name, options) => {
      const seen = await run(
        await nxEnvironment(DEVELOPMENT, {}, { target: 'check' }),
        options,
        'check',
      );
      expect(seen).not.toHaveProperty('DB_DATABASE');
      expect(seen).not.toHaveProperty('ROOT_TOKEN');
    },
  );

  it('keeps a different value from the shell or CI', async () => {
    const env = await nxEnvironment(DEVELOPMENT, {
      DB_DATABASE: '/ci/tests.sqlite',
      ONLY_CI: '1',
    });
    for (const seen of [await run(env), await run(env, serve, 'serve')]) {
      expect(seen).toMatchObject({
        DB_DATABASE: '/ci/tests.sqlite',
        ONLY_CI: '1',
      });
      expect(seen).not.toHaveProperty('APP_ENV');
    }
  });

  it("counts the same value in the shell as the file's", async () => {
    const env = await nxEnvironment(DEVELOPMENT, {
      DB_DATABASE: '/data/dev.sqlite',
    });
    expect(await run(env)).not.toHaveProperty('DB_DATABASE');
  });

  it('keeps what was written for the task', async () => {
    const files = {
      ...DEVELOPMENT,
      'apps/api/.env.test':
        'DB_DATABASE=/data/${NAME}.sqlite\nNAME=test\nDB_CONNECTION=sqlite\n',
    };
    const expected = {
      DB_DATABASE: '/data/test.sqlite',
      DB_CONNECTION: 'sqlite', // The same as in .env, but written for tests.
    };
    const seen = await run(await nxEnvironment(files));
    expect(seen).toMatchObject(expected);
    expect(seen).not.toHaveProperty('APP_ENV');
    // Even when a tool such as direnv has put `.env` in the shell.
    const direnv = { DB_DATABASE: '/data/dev.sqlite' };
    expect(await run(await nxEnvironment(files, direnv))).toMatchObject(
      expected,
    );
  });

  it("keeps Nx's order between the app's .env and task files at the root", async () => {
    const files = {
      ...DEVELOPMENT,
      '.env.test': 'DB_DATABASE=/data/test.sqlite\n',
      '.env.serve': 'DB_DATABASE=/data/serve.sqlite\n',
    };
    // A test doesn't get the app's `.env`, so the root's test file is next.
    expect((await run(await nxEnvironment(files))).DB_DATABASE).toBe(
      '/data/test.sqlite',
    );
    // Laravel reads the app's `.env` here, and it still comes first.
    const env = await nxEnvironment(files, {}, { target: 'serve' });
    expect(await run(env, serve, 'serve')).not.toHaveProperty('DB_DATABASE');
  });

  it('keeps what was written for the configuration', async () => {
    const env = await nxEnvironment(DEVELOPMENT, { APP_ENV: 'local' });
    await writeFile(join(root, 'apps/api/.env.ci'), 'APP_ENV=local\n');
    const seen = await run(env, {}, 'test', 'ci');
    expect(seen.APP_ENV).toBe('local');
    expect(seen).not.toHaveProperty('DB_DATABASE');
  });

  it.each([true, false])(
    'recognizes a value with other variables in it (files together: %s)',
    async (together) => {
      const env = await nxEnvironment(
        {
          '.env': 'DB_HOST=127.0.0.1\n',
          'apps/api/.env': [
            'DB_URL=mysql://${DB_USER}:$DB_PASSWORD@${DB_HOST}/${DB_DATABASE:-dev}',
            'DB_USER=me',
            'DB_PASSWORD="p\\$ss"',
            'DB_READ_URL="${DB_URL}?read=1"',
            'HOME_STORE=${HOME}/store',
          ].join('\n'),
        },
        { DB_USER: 'ci', HOME: '/home/me' },
        { together },
      );
      expect(env.DB_URL).toMatch(/^mysql:\/\/ci:/);
      const seen = await run(env);
      for (const name of ['DB_URL', 'DB_READ_URL', 'DB_PASSWORD', 'HOME_STORE'])
        expect(seen, name).not.toHaveProperty(name);
      expect(seen).toMatchObject({ DB_USER: 'ci', HOME: '/home/me' });
    },
  );

  it('keeps a shell variable that .env only passes on', async () => {
    const env = await nxEnvironment(
      { 'apps/api/.env': 'PATH_COPY=${PATH_COPY}\nDB_URL=${DB_URL:-dev}\n' },
      { PATH_COPY: '/bin', DB_URL: 'sqlite://ci' },
    );
    expect(await run(env)).toMatchObject({
      PATH_COPY: '/bin',
      DB_URL: 'sqlite://ci',
    });
  });

  it("gives other commands everything except the app's own .env", async () => {
    const files = {
      ...DEVELOPMENT,
      'apps/api/.env.local': 'APP_ENV=mine\nLOCAL_ONLY=1\n',
      'apps/api/.env.serve': 'SERVER_PORT=8123\n',
    };
    const env = await nxEnvironment(files, {}, { target: 'serve' });
    const seen = await run(env, serve, 'serve');
    expect(seen).toMatchObject({
      APP_ENV: 'mine',
      LOCAL_ONLY: '1',
      ROOT_TOKEN: 'from-root',
      SERVER_PORT: '8123',
    });
    // Laravel reads this one again itself, so a change to it is noticed.
    expect(seen).not.toHaveProperty('DB_DATABASE');
  });

  it.each([
    ['Composer', { tool: 'composer', args: ['install'] }],
    ['Composer', { tool: 'composer', args: ['require', 'pestphp/pest'] }],
    ['npm', { tool: 'npm', args: ['run', 'build'] }],
    ['Herd itself', { tool: 'herd', args: ['link', 'api'] }],
  ] as [string, Partial<CommandOptions>][])(
    'leaves the environment alone for %s',
    async (_name, options) => {
      const env = await nxEnvironment(DEVELOPMENT, {}, { target: 'install' });
      expect(await run(env, options, 'install')).toMatchObject(env);
    },
  );

  it('changes nothing when Nx loads no files', async () => {
    const env = await nxEnvironment(DEVELOPMENT);
    env.NX_LOAD_DOT_ENV_FILES = 'false';
    expect(await run(env)).toMatchObject(env);
  });

  it('works in an app at the root of the repository', async () => {
    const env = await nxEnvironment(
      { '.env': 'APP_ENV=local\nDB_DATABASE=dev\n', '.env.local': 'EXTRA=1\n' },
      {},
      { app: '.' },
    );
    expect(await run(env, { root: '.' })).not.toHaveProperty('DB_DATABASE');
    const seen = await run(env, { root: '.', ...serve }, 'serve');
    expect(seen).not.toHaveProperty('DB_DATABASE');
    expect(seen.EXTRA).toBe('1');
  });

  it('works without an .env', async () => {
    const env = await nxEnvironment({}, { DB_DATABASE: 'ci' });
    expect((await run(env)).DB_DATABASE).toBe('ci');
  });

  it('ignores the case of names on Windows only', async () => {
    await nxEnvironment({ 'apps/api/.env': 'db_database=dev\n' });
    const task = {
      workspaceRoot: root,
      appRoot: join(root, 'apps/api'),
      target: 'test',
      test: true,
    };
    const env = { DB_DATABASE: 'dev', Path: 'C:\\php' };
    expect(phpEnvironment(task, env, 'win32')).toEqual({ Path: 'C:\\php' });
    expect(phpEnvironment(task, env, 'linux')).toEqual(env);
  });

  it('never prints a value from an env file', async () => {
    const print = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ];
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 1));
      return child as ReturnType<typeof spawn>;
    });
    const failure = await run(await nxEnvironment(DEVELOPMENT)).catch(
      (error: Error) => `${error.stack}${JSON.stringify(error)}`,
    );
    expect(failure).toContain('php failed (1)');
    expect(failure).not.toContain('dev.sqlite');
    for (const spy of print) expect(spy).not.toHaveBeenCalled();
  });
});
