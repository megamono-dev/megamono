import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { writeSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { ExecutorContext } from '@nx/devkit';
import { phpCommand, type PhpCommand } from '../lib/php-command';
import { phpEnvironment } from '../lib/task-environment';
import command, { type CommandOptions } from './command';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

// The libraries Nx itself reads env files with.
const nx = createRequire(require.resolve('nx/package.json'));
const { config } = nx('dotenv');
const { expand } = nx('dotenv-expand');

type Env = Record<string, string | undefined>;
const phpunit = (...tags: string[]) =>
  `<phpunit><php>\n${tags.join('\n')}\n</php></phpunit>\n`;
const FOR_TESTS = '<env name="DB_DATABASE" value=":memory:"/>';
const SAFE = { 'apps/api/phpunit.xml': phpunit(FOR_TESTS) };
const DEVELOPMENT = {
  '.env': 'ROOT_TOKEN=from-root\n',
  'apps/api/.env':
    'APP_ENV=local\nDB_CONNECTION=sqlite\nDB_DATABASE=/data/dev.sqlite\nDB_URL=\n',
  'apps/api/phpunit.xml': phpunit(
    '<env name="APP_ENV" value="testing"/>',
    FOR_TESTS,
  ),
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
    projectRoot?: string,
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
          projects: { api: { root: projectRoot ?? app } },
        },
      } as unknown as ExecutorContext,
    );
    const started = vi.mocked(spawn).mock.lastCall?.[2].env as Env | undefined;
    return started ?? process.env;
  }
  const serve = { args: ['artisan', 'serve'] };

  it('leaves out what the app sets for tests, and nothing else', async () => {
    const env = await nxEnvironment({
      ...DEVELOPMENT,
      '.env.local': 'CACHE_STORE=redis\nMAIL_MAILER=smtp\n',
      'apps/api/.local.env': 'SESSION_DRIVER=redis\n',
      'apps/api/phpunit.xml': phpunit(
        FOR_TESTS,
        "<server value='array' name='CACHE_STORE' />",
        '<env name="SESSION_DRIVER" value="array" force="true"/>',
        '<!-- <env name="MAIL_MAILER" value="array"/> -->',
      ),
    });
    const seen = await run(env);
    for (const name of [
      'APP_ENV',
      'DB_CONNECTION',
      'DB_DATABASE',
      'DB_URL',
      'CACHE_STORE',
      'SESSION_DRIVER',
    ])
      expect(seen, name).not.toHaveProperty(name);
    expect(seen).toMatchObject({
      ROOT_TOKEN: 'from-root',
      MAIL_MAILER: 'smtp',
      PATH: process.env.PATH,
    });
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
    ['a long option', { args: ['--define', 'a=1', 'artisan', 'test'] }],
    ['infection', { args: ['vendor/bin/infection'] }],
    ['behat', { args: ['vendor/bin/behat'] }],
    ['codeception', { args: ['vendor/bin/codecept', 'run'] }],
  ] as [string, Partial<CommandOptions>][])(
    'treats %s as a test in a target with any name',
    async (name, options) => {
      const seen = await run(
        await nxEnvironment(
          {
            '.env': 'DB_DATABASE=/data/dev.sqlite\n',
            'apps/api/.env.testing': 'DB_DATABASE=/data/test.sqlite\n',
            'apps/api/.env.dusk.local': 'DB_DATABASE=/data/test.sqlite\n',
            'apps/api/phpunit.xml': phpunit(
              '<env name="APP_ENV" value="testing"/>',
            ),
          },
          name === 'behat' || name === 'codeception'
            ? { APP_ENV: 'testing' }
            : {},
          { target: 'check' },
        ),
        options,
        'check',
      );
      expect(seen).not.toHaveProperty('DB_DATABASE');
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
          'apps/api/.env': [
            'DB_HOST=127.0.0.1',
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
    ['a test package', { tool: 'composer', args: ['require', 'pestphp/pest'] }],
    ['a folder', { tool: 'composer', args: ['-d', 'test', 'install'] }],
    ['npm', { tool: 'npm', args: ['ci'] }],
  ] as [string, Partial<CommandOptions>][])(
    'keeps logins for commands that install packages, but no database: %s',
    async (_name, options) => {
      const target = 'install-test';
      const env = await nxEnvironment(
        {
          '.env': 'DB_HOST=root-host\n',
          'apps/api/.env':
            'APP_ENV=local\nREGISTRY_LOGIN=me\nDB_DATABASE=/data/dev.sqlite\nMONGODB_URI=dev\n',
          'apps/api/config/database.php': "<?php env('MONGODB_URI');",
        },
        {},
        { target },
      );
      const seen = await run(env, options, target);
      expect(seen).toMatchObject({
        REGISTRY_LOGIN: 'me',
        DB_HOST: 'root-host',
      });
      for (const name of ['APP_ENV', 'DB_DATABASE', 'MONGODB_URI'])
        expect(seen, name).not.toHaveProperty(name);
    },
  );

  it('sees tests in the scripts that installing runs by itself', async () => {
    const env = await nxEnvironment({
      '.env': 'DB_DATABASE=/data/dev.sqlite\n',
      'apps/api/composer.json': JSON.stringify({
        scripts: {
          'pre-commit': '@check',
          'post-install-cmd': '@check',
          check: '@php artisan test',
        },
      }),
    });
    const composer = (command: string) =>
      run(env, { tool: 'composer', args: [command] }, 'setup');
    await expect(composer('install')).rejects.toThrow('nothing was run');
    await writeFile(
      join(root, 'apps/api/composer.json'),
      JSON.stringify({
        scripts: { 'pre-commit': '@check', check: '@php artisan test' },
      }),
    );
    expect((await composer('install')).DB_DATABASE).toBe('/data/dev.sqlite');
  });

  it.each([
    ['another PHP script', { args: ['scripts/deploy.php'] }],
    ['a Composer command it does not know', { tool: 'composer', args: ['up'] }],
    [
      'an npm command it does not know',
      { tool: 'npm', args: ['exec', 'vite'] },
    ],
    ['Herd itself', { tool: 'herd', args: ['link', 'api'] }],
  ] as [string, Partial<CommandOptions>][])(
    "leaves the app's .env out of %s, and keeps the task's own file",
    async (_name, options) => {
      const files = {
        ...DEVELOPMENT,
        'apps/api/.env.deploy': 'DEPLOY_KEY=for-deploy\n',
      };
      const env = await nxEnvironment(files, {}, { target: 'deploy' });
      const seen = await run(env, options, 'deploy');
      expect(seen).not.toHaveProperty('DB_DATABASE');
      expect(seen).toMatchObject({
        DEPLOY_KEY: 'for-deploy',
        ROOT_TOKEN: 'from-root',
      });
    },
  );

  it('goes by what a command runs before what its target is called', async () => {
    const env = await nxEnvironment(
      {
        ...DEVELOPMENT,
        '.env': 'DB_DATABASE=/data/live.sqlite\n',
        'apps/api/.env': '',
      },
      {},
      { target: 'deploy-test' },
    );
    const migrate = { args: ['artisan', 'migrate', '--force'] };
    expect((await run(env, migrate, 'deploy-test')).DB_DATABASE).toBe(
      '/data/live.sqlite',
    );
  });

  it('knows that a script named test:lint only checks code', async () => {
    const env = await nxEnvironment({
      '.env': 'DB_DATABASE=/data/dev.sqlite\n',
      'apps/api/composer.json': JSON.stringify({
        scripts: { 'test:lint': 'pint --parallel --test' },
      }),
    });
    const lint = { tool: 'composer' as const, args: ['run', 'test:lint'] };
    expect(await run(env, lint, 'test-lint')).toMatchObject(env);
  });

  it("finds the tests that one of the app's own artisan commands starts", async () => {
    const env = await nxEnvironment(
      {
        '.env': 'DB_DATABASE=/data/dev.sqlite\n',
        'apps/api/phpunit.xml': phpunit(FOR_TESTS),
        'apps/api/app/Console/Commands/Check.php':
          "<?php $signature = 'app:check'; $this->call('test');",
      },
      {},
      { target: 'check' },
    );
    const own = { args: ['artisan', 'app:check'] };
    // Before its tests, that command may itself change the app's database.
    await expect(run(env, own, 'check')).rejects.toThrow('one target');
  });

  it.each([
    ['schedule:test', { args: ['artisan', 'schedule:test'] }],
    ['a comment about phpunit', { tool: 'composer', args: ['run', 'deploy'] }],
  ] as [string, Partial<CommandOptions>][])(
    'does not take %s for tests',
    async (_name, options) => {
      const env = await nxEnvironment(
        {
          '.env': 'DB_DATABASE=/data/live.sqlite\n',
          'apps/api/phpunit.xml': phpunit(FOR_TESTS),
          'apps/api/composer.json': JSON.stringify({
            scripts: { deploy: 'bash deploy.sh' },
          }),
          'apps/api/deploy.sh':
            "#!/bin/sh\n# phpunit doesn't run here\nphp artisan migrate --force # not phpunit\n",
        },
        {},
        { target: 'deploy' },
      );
      expect((await run(env, options, 'deploy')).DB_DATABASE).toBe(
        '/data/live.sqlite',
      );
    },
  );

  const WITHOUT = {
    '.env': 'DB_DATABASE=/data/dev.sqlite\n',
    'apps/api/phpunit.xml': phpunit(),
  };

  it.each([
    ["PHP's own -c", { args: ['-c', 'docker/php', 'artisan', 'test'] }, SAFE],
    ['@putenv', { tool: 'composer', args: ['run', 'putenv'] }, WITHOUT],
    ['NAME=value', { tool: 'npm', args: ['run', 'inline'] }, WITHOUT],
  ] as [string, Partial<CommandOptions>, Record<string, string>][])(
    'does not stop because of %s',
    async (_name, options, files) => {
      const env = await nxEnvironment({
        '.env': 'DB_DATABASE=/data/dev.sqlite\n',
        ...files,
        'apps/api/docker/php/php.ini': '',
        'apps/api/composer.json': JSON.stringify({
          scripts: {
            putenv: ['@putenv DB_DATABASE=:memory:', '@php artisan test'],
          },
        }),
        'apps/api/package.json': JSON.stringify({
          scripts: { inline: 'A=1 DB_DATABASE=:memory: php artisan test' },
        }),
      });
      expect(await run(env, options)).not.toHaveProperty('DB_DATABASE');
    },
  );

  it.each([
    [
      [
        '@php artisan test',
        '@putenv DB_DATABASE=:memory:',
        '@php artisan test',
      ],
    ],
    [['DB_DATABASE=:memory: php artisan test', '@php artisan test']],
    [['DB_DATABASE=:memory: php artisan test & php artisan test']],
  ])('stops when a script sets the database too late: %j', async (lines) => {
    const env = await nxEnvironment({
      ...WITHOUT,
      'apps/api/composer.json': JSON.stringify({ scripts: { check: lines } }),
    });
    await expect(
      run(env, { tool: 'composer', args: ['run', 'check'] }),
    ).rejects.toThrow('nothing was run');
  });

  it.each([
    ['phpunit.xml', ['artisan', 'test'], 'phpunit.xml'],
    ['phpunit.xml.dist', ['artisan', 'test'], 'phpunit.xml.dist'],
    ['other.xml', ['artisan', 'test', '-c', 'other.xml'], 'other.xml'],
    ['phpunit.dusk.xml', ['artisan', 'dusk'], 'phpunit.dusk.xml'],
    ['phpunit.xml', ['artisan', 'dusk'], '.env.dusk'],
    ['phpunit.xml', ['vendor/bin/behat'], undefined],
  ])('names the file to change: %s for %j', async (file, args, named) => {
    const env = await nxEnvironment(
      { '.env': WITHOUT['.env'], [`apps/api/${file}`]: phpunit() },
      {},
      { target: 'e2e' },
    );
    const message = await run(env, { args }, 'e2e').catch(
      (error: Error) => error.message,
    );
    expect(message).toContain(
      named
        ? `\nSet it in apps/api/${named}, or move the line to apps/api/.env.e2e.`
        : '\nMove the line to apps/api/.env.e2e.',
    );
  });

  it.each([
    ['MONGODB_URI', true],
    ['LANDLORD_URL', true],
    ['WAREHOUSE', true],
    ['DATABASE_URL', false], // Another app's: config/database.php has no such name.
    ['REDIS_URL', false],
    ['APP_NAME', false],
    ['DB_HOST', false],
  ])('stops for %s from the root .env: %s', async (name, stops) => {
    const env = await nxEnvironment({
      '.env': `${name}=dev\n`,
      'apps/api/phpunit.xml': phpunit(FOR_TESTS),
      'apps/api/config/database.php': `<?php return [
        'uri' => env('MONGODB_URI'), 'url' => env('LANDLORD_URL'),
        'database' => env('WAREHOUSE', 'main'), 'host' => env('DB_HOST'),
        'prefix' => env('APP_NAME'), 'redis' => env('REDIS_URL')];`,
    });
    const started = run(env);
    if (stops)
      await expect(started).rejects.toThrow(`${name} comes from .env,`);
    else expect((await started)[name]).toBe('dev');
  });

  it.each([
    [':memory:', '', true],
    ['app_test', '', true],
    ['app-testing', '', true],
    ['/data/tests.sqlite', '', true],
    ['/test/dev.sqlite', '', false],
    ['/data/dev.sqlite?mode=test', '', false],
    ['file:dev?x=/test', '', false],
    ['latest', '', false],
    ['test_copy_of_live', '', false],
    ['mysql://host/app_test', '', false],
    ['app_test', 'DB_URL=mysql://host/dev\n', false],
  ])(
    'lets %s from .env.local through (%s): %s',
    async (value, more, passes) => {
      const env = await nxEnvironment({
        'apps/api/.env': `DB_DATABASE=/data/dev.sqlite\n${more}`,
        'apps/api/.env.local': `DB_CONNECTION=sqlite\nDB_DATABASE=${value}\n`,
        'apps/api/phpunit.xml': phpunit(),
      });
      const started = run(env);
      if (passes) expect((await started).DB_DATABASE).toBe(value);
      else await expect(started).rejects.toThrow('nothing was run');
    },
  );

  it.each([
    ['nothing names a test database', '', [], ['DB_DATABASE', 'phpunit.xml']],
    ['phpunit.xml does', '', [FOR_TESTS], undefined],
    [
      "the app's DB_URL overrides it",
      'DB_URL=a://b/dev\n',
      [FOR_TESTS],
      ['DB_URL', 'phpunit.xml'],
    ],
    [
      'the command never reads phpunit.xml',
      '',
      [FOR_TESTS],
      ['DB_DATABASE', '.env.test'],
      ['artisan', 'migrate', '--env=testing'],
    ],
  ] as [string, string, string[], string[]?, string[]?][])(
    'says so when %s',
    async (_name, more, tags, named, args = ['artisan', 'test']) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.stubEnv('CI', '');
      const env = await nxEnvironment({
        'apps/api/.env': `DB_DATABASE=/data/dev.sqlite\n${more}`,
        'apps/api/phpunit.xml': phpunit(...tags),
        'apps/api/config/database.php': '<?php',
      });
      await run(env, { args });
      if (named)
        expect(log.mock.lastCall?.[0]).toMatch(
          new RegExp(
            `^Nothing sets ${named[0]} for these tests.* in apps/api/${named[1]}\\.$`,
          ),
        );
      else expect(log).not.toHaveBeenCalled();
      log.mockRestore();
    },
  );

  it.each([
    ['.env.local', undefined, ['@php artisan migrate:fresh --force'], true],
    ['.env.production', 'production', ['@php artisan db:seed'], true],
    ['.env.local', undefined, ['@php artisan migrate --env=testing'], false],
    ['.env.local', undefined, ['@php artisan app:import'], true],
    ['.env.local', undefined, ['php artisan about & php artisan app:go'], true],
    ['.env.local', undefined, ['@php artisan app:import --env=ci'], false],
    ['.env.local', undefined, ['@php artisan cache:clear 2>&1'], false],
    ['.env.local', undefined, ['@php artisan config:clear'], false],
  ])(
    'stops when tests and a migration need different databases: %s, %s, %s',
    async (file, configuration, lines, stops) => {
      const env = await nxEnvironment({
        'apps/api/.env': 'DB_DATABASE=/data/dev.sqlite\n',
        'apps/api/.env.local': 'DB_DATABASE=/data/other.sqlite\n',
        [`apps/api/${file}`]: 'DB_DATABASE=/data/other.sqlite\n',
        'apps/api/phpunit.xml': phpunit(FOR_TESTS),
        'apps/api/composer.json': JSON.stringify({
          scripts: { deploy: ['@php artisan test', ...lines] },
        }),
      });
      const started = run(
        env,
        { tool: 'composer', args: ['run', 'deploy'] },
        'deploy',
        configuration,
      );
      if (!stops)
        return expect(await started).not.toHaveProperty('DB_DATABASE');
      const message = await started.catch((error: Error) => error.message);
      expect(message).toContain('DB_DATABASE comes from apps/api/.env.');
      expect(message).toContain('nothing was run');
      expect(message).toContain('one target');
      expect(message).not.toContain('.sqlite');
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.each(['test', 'unitTests', 'ci:tests'])(
    'goes by the name of target %s when the command is unknown',
    async (target) => {
      const env = await nxEnvironment(
        {
          ...DEVELOPMENT,
          '.env': 'CACHE_STORE=redis\n',
          'apps/api/phpunit.xml': phpunit(
            '<env name="CACHE_STORE" value="array"/>',
            FOR_TESTS,
          ),
        },
        {},
        { target },
      );
      const options = { args: ['tools/check.php'] };
      expect(await run(env, options, target)).not.toHaveProperty('CACHE_STORE');
      expect((await run(env, options, 'check')).CACHE_STORE).toBe('redis');
    },
  );

  it("reads the project's files when the command runs in a folder inside it", async () => {
    const env = await nxEnvironment(
      {
        'apps/api/.env': 'DB_DATABASE=/data/dev.sqlite\n',
        'apps/api/backend/phpunit.xml': phpunit(FOR_TESTS),
      },
      {},
    );
    const seen = await run(
      env,
      { root: 'apps/api/backend' },
      'test',
      undefined,
      'apps/api',
    );
    expect(seen).not.toHaveProperty('DB_DATABASE');
  });

  it("keeps the project's .env when Laravel is in a folder inside the project", async () => {
    const env = await nxEnvironment({
      'apps/api/.env': 'DB_DATABASE=/data/dev.sqlite\n',
      'apps/api/backend/.env': 'DB_DATABASE=/data/other.sqlite\n',
    });
    const start = (options: Partial<CommandOptions>) =>
      run(
        env,
        { root: 'apps/api/backend', ...options },
        'reset',
        undefined,
        'apps/api',
      );
    expect(await start({ args: ['artisan', 'migrate:fresh'] })).toMatchObject({
      DB_DATABASE: '/data/dev.sqlite',
    });
    expect(
      await start({ tool: 'composer', args: ['install'] }),
    ).not.toHaveProperty('DB_DATABASE');
  });

  it('keeps a shell value that a task file repeats', async () => {
    const env = await nxEnvironment(
      {
        '.env': 'DB_DATABASE=/data/ci.sqlite\n',
        '.env.test': 'DB_DATABASE=/data/ci.sqlite\n',
        'apps/api/.env.test': 'DB_DATABASE=/data/test.sqlite\n',
      },
      { DB_DATABASE: '/data/ci.sqlite' },
    );
    expect((await run(env)).DB_DATABASE).toBe('/data/ci.sqlite');
  });

  it('leaves values out when Nx is told to load no files', async () => {
    // Nx still reads the root files when it starts, and can leave some behind.
    const env = await nxEnvironment(
      {
        ...DEVELOPMENT,
        '.env': 'DB_DATABASE="${LAB}/dev.sqlite"\n',
        'apps/api/.env': '',
      },
      { LAB: '/data' },
    );
    env.NX_LOAD_DOT_ENV_FILES = 'false';
    expect(env.DB_DATABASE).toBe('/data/dev.sqlite');
    expect(await run(env)).not.toHaveProperty('DB_DATABASE');
  });

  it("names what .env.testing lacks in CI, because the app's .env isn't read", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubEnv('CI', 'true');
    const env = await nxEnvironment({
      'apps/api/.env': 'DB_DATABASE=/data/ci.sqlite\n',
      'apps/api/.env.testing': 'APP_NAME=tests\n',
      'apps/api/phpunit.xml': phpunit('<env name="APP_ENV" value="testing"/>'),
    });
    await run(env);
    expect(log.mock.lastCall?.[0]).toContain(': DB_DATABASE. ');
    log.mockRestore();
  });

  it.each([
    ['one of two files', phpunit(), ['-c', 'phpunit.xml', '-c', 'other.xml']],
    ['a tag outside <php>', `<phpunit><a>${FOR_TESTS}</a></phpunit>`, []],
  ])('stops when only %s names the database', async (_name, xml, more) => {
    const env = await nxEnvironment({
      '.env': 'DB_DATABASE=/data/dev.sqlite\n',
      'apps/api/phpunit.xml': more.length ? phpunit(FOR_TESTS) : xml,
      'apps/api/other.xml': xml,
    });
    await expect(
      run(env, { args: ['artisan', 'test', ...more] }),
    ).rejects.toThrow('nothing was run');
  });

  it('names what it left out in CI, without the values', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const env = await nxEnvironment(DEVELOPMENT, {
      DB_DATABASE: '/data/dev.sqlite',
    });
    vi.stubEnv('CI', '');
    await run(env);
    expect(log).not.toHaveBeenCalled();
    await run({ ...env, CI: 'true' });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.lastCall?.[0]).toMatch(
      /: APP_ENV, DB_DATABASE\. .*\.env\.test /,
    );
    expect(log.mock.lastCall?.[0]).not.toContain('dev.sqlite');
    log.mockRestore();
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
    const command = phpCommand(
      'php',
      ['artisan', 'test'],
      join(root, 'apps/api'),
    ) as PhpCommand;
    const task = { command, workspaceRoot: root, target: 'test' };
    const env = { DB_DATABASE: 'dev', Path: 'C:\\php' };
    expect(phpEnvironment(task, env, 'win32').env).toEqual({ Path: 'C:\\php' });
    expect(phpEnvironment(task, env, 'linux').env).toEqual(env);
  });

  it('never prints a value from an env file', async () => {
    vi.stubEnv('CI', '');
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

  describe('with real PHP and a real SQLite database', () => {
    const php = spawnSync(
      'php',
      ['-r', 'exit(extension_loaded("pdo_sqlite") ? 0 : 1);'],
      { timeout: 30_000 },
    );
    const missing =
      process.platform === 'win32'
        ? 'its stand-in commands are shell scripts'
        : php.status !== 0 && 'it needs `php` on the PATH, with pdo_sqlite';
    if (missing) {
      // A skipped test can go unnoticed in CI, so there it has to run.
      if (process.env.CI && process.platform !== 'win32') {
        it('has what it needs', () => expect.fail(`In CI, ${missing}.`));
        return;
      }
      it.skip(`skipped, because ${missing}`, () => undefined);
      // Vitest hides what a passing file logs, so write it directly.
      writeSync(
        2,
        `SKIPPED: the real database wipe tests, because ${missing}.\n`,
      );
      return;
    }

    /** Reads settings in the order PHPUnit and Laravel do, then empties the database. */
    const ARTISAN = `<?php
$file = 'phpunit.xml';
foreach ($argv as $at => $arg) if ($arg === '-c' || $arg === '--configuration') $file = $argv[$at + 1];
foreach (simplexml_load_file($file)->php->children() as $tag => $variable) {
  $name = (string) $variable['name'];
  if ($tag === 'server') $_SERVER[$name] = (string) $variable['value'];
  elseif (getenv($name) === false) { putenv($name.'='.$variable['value']); $_SERVER[$name] = (string) $variable['value']; }
}
$env = '.env.'.($_SERVER['APP_ENV'] ?? '');
foreach (file(is_file($env) ? $env : '.env', FILE_IGNORE_NEW_LINES) as $line) {
  [$name, $value] = explode('=', $line, 2) + ['', ''];
  if ($name !== '' && !isset($_SERVER[$name])) $_SERVER[$name] = $value;
}
$database = new PDO('sqlite:'.($_SERVER['DB_DATABASE'] ?? 'database.sqlite'));
$database->exec('drop table if exists users');
$database->exec('create table users (name text)');
`;
    const sqlite = (path: string, code: string) => {
      const { stdout, stderr, status } = spawnSync(
        'php',
        ['-r', `$db = new PDO('sqlite:'.$argv[1]); ${code}`, path],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(status, stderr).toBe(0);
      return stdout.trim();
    };
    const users = (name: string) =>
      sqlite(
        join(root, name),
        "echo $db->query('select count(*) from users')->fetchColumn();",
      );
    let real: typeof import('node:child_process');

    beforeEach(async () => {
      real = await vi.importActual('node:child_process');
      vi.mocked(spawn).mockImplementation(real.spawn as typeof spawn);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      for (const name of ['dev', 'mine', 'test'])
        sqlite(
          join(root, `${name}.sqlite`),
          "$db->exec('create table users (name text)'); $db->exec(\"insert into users values ('a'), ('b')\");",
        );
      await mkdir(join(root, 'bin'));
      await mkdir(join(root, 'apps/api/scripts'));
      await writeFile(join(root, 'apps/api/artisan'), ARTISAN);
      await writeFile(
        join(root, 'apps/api/scripts/ci.php'),
        "<?php passthru(escapeshellarg(PHP_BINARY).' artisan test');\n",
      );
      await writeFile(
        join(root, 'apps/api/scripts/requires.php'),
        "<?php require __DIR__.'/ci.php';\n",
      );
      await writeFile(
        join(root, 'apps/api/scripts/make.php'),
        "<?php passthru('make check');\n",
      );
      await writeFile(
        join(root, 'apps/api/composer.json'),
        JSON.stringify({
          scripts: {
            test: ['@php artisan config:clear --ansi', '@php artisan test'],
            'ci:check': ['@test'],
            quality: '@php artisan test',
          },
          'scripts-aliases': { quality: ['qq'] },
        }),
      );
      await writeFile(
        join(root, 'apps/api/package.json'),
        JSON.stringify({
          scripts: { check: 'php artisan test', test: 'php artisan test' },
        }),
      );
      // Stand-ins, because only the environment they pass on matters here.
      for (const tool of ['composer', 'npm', 'make']) {
        await writeFile(
          join(root, 'bin', tool),
          '#!/bin/sh\nexec php artisan test\n',
        );
        await chmod(join(root, 'bin', tool), 0o755);
      }
    });
    afterEach(() => vi.restoreAllMocks());

    /** Names a database by its file: `dev.sqlite` in the workspace. */
    const placed = (values: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(values).map(([name, text]) => [
          name,
          text.replace(/@(\w+)/g, (_match, db) => join(root, `${db}.sqlite`)),
        ]),
      );
    const environment = async (
      files: Record<string, string>,
      shell: Record<string, string>,
      target = 'check',
    ) =>
      nxEnvironment(
        placed({ 'apps/api/.env': '', ...files }),
        {
          ...placed(shell),
          PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`,
        },
        { target },
      );

    const NO_DATABASE = { 'apps/api/phpunit.xml': phpunit() };
    const APP = { 'apps/api/.env': 'DB_DATABASE=@dev\n', ...SAFE };
    const ROOT = { '.env': 'DB_DATABASE=@dev\n', ...SAFE };

    it('empties the database without this plugin, so these tests mean something', async () => {
      const env = await environment(APP, {});
      expect(users('dev.sqlite')).toBe('2');
      real.spawnSync('php', ['artisan', 'test'], {
        cwd: join(root, 'apps/api'),
        env: env as NodeJS.ProcessEnv,
      });
      expect(users('dev.sqlite')).toBe('0');
    });

    const commands: [string, Partial<CommandOptions>][] = [
      ['artisan test', {}],
      ['a long option', { args: ['--define', 'a=1', 'artisan', 'test'] }],
      ['a PHP script', { args: ['scripts/ci.php'] }],
      ['ci:check', { tool: 'composer', args: ['run', 'ci:check'] }],
      ['quality', { tool: 'composer', args: ['run', 'quality'] }],
      [
        '--timeout',
        { tool: 'composer', args: ['run', '--timeout', '0', 'test'] },
      ],
      [
        '--working-dir',
        { tool: 'composer', args: ['--working-dir', '.', 'test'] },
      ],
      ['-d', { tool: 'composer', args: ['-d', '.', 'test'] }],
      ['a shortened name', { tool: 'composer', args: ['ci:c'] }],
      ['an alias', { tool: 'composer', args: ['qq'] }],
      ['npm', { tool: 'npm', args: ['run', 'check'] }],
      ['npm it', { tool: 'npm', args: ['it'] }],
      ['npm rum', { tool: 'npm', args: ['rum', 'check'] }],
    ];
    it.each([
      ['a file that another one requires', 'scripts/requires.php'],
      ['make', 'scripts/make.php'],
    ])("keeps your data with %s and the app's .env", async (_name, script) => {
      await run(await environment(APP, {}), { args: [script] }, 'check');
      expect(users('dev.sqlite')).toBe('2');
    });
    it('uses the test database that .env.local names', async () => {
      const files = {
        ...APP,
        ...NO_DATABASE,
        'apps/api/.env.local': 'DB_DATABASE=@test\n',
      };
      await run(await environment(files, {}, 'test'));
      expect(users('dev.sqlite')).toBe('2');
      expect(users('test.sqlite')).toBe('0');
    });
    it.each(
      commands.flatMap(([name, options]) => [
        [name, "the app's .env", APP, options] as const,
        [name, 'the root .env', ROOT, options] as const,
      ]),
    )(
      'keeps your data with %s and %s',
      async (_name, _where, files, options) => {
        await run(await environment(files, {}), options, 'check');
        expect(users('dev.sqlite')).toBe('2');
      },
    );

    it.each([
      ['a file', {}],
      ['the shell', { DB_DATABASE: '@mine' }],
    ])(
      'stops when only %s names a database that phpunit.xml does not',
      async (_name, shell) => {
        const files = {
          ...APP,
          ...NO_DATABASE,
          'apps/api/.env.local': 'DB_DATABASE=@mine\n',
        };
        const error = await run(await environment(files, shell, 'test')).catch(
          (failure: Error) => failure.message,
        );
        expect(error).toContain(
          'DB_DATABASE comes from apps/api/.env.local, and nothing sets it for tests.',
        );
        expect(error).not.toContain('.sqlite');
        expect(spawn).not.toHaveBeenCalled();
        expect(users('dev.sqlite') + users('mine.sqlite')).toBe('22');
      },
    );

    it.each([
      ['only the root .env names one', { ...ROOT, ...NO_DATABASE }, {}],
      [
        "the app's .env hides the one in .env.local at the root",
        { ...APP, ...NO_DATABASE, '.env.local': 'DB_DATABASE=@test\n' },
        {},
      ],
      [
        '.env.testing does not name one',
        {
          ...ROOT,
          'apps/api/.env.testing': 'APP_NAME=tests\n',
          'apps/api/phpunit.xml': phpunit(
            '<env name="APP_ENV" value="testing"/>',
          ),
        },
        {},
      ],
      [
        'the command names another file',
        { ...ROOT, 'apps/api/other.xml': phpunit() },
        { args: ['artisan', 'test', '--configuration', 'other.xml'] },
      ],
      [
        'phpunit.xml sets DB_DATABASE and the file sets DB_URL',
        { ...SAFE, '.env': 'DB_URL=sqlite://@dev\n' },
        {},
      ],
    ] as [string, Record<string, string>, Partial<CommandOptions>][])(
      'stops when %s',
      async (_name, files, options) => {
        await expect(
          run(await environment(files, {}, 'test'), options),
        ).rejects.toThrow('nothing was run');
        expect(users('dev.sqlite')).toBe('2');
      },
    );

    it('uses the database that only the shell names', async () => {
      const files = { ...APP, ...NO_DATABASE };
      await run(await environment(files, { DB_DATABASE: '@test' }, 'test'));
      expect(users('dev.sqlite')).toBe('2');
      expect(users('test.sqlite')).toBe('0');
    });

    it('uses the file for a ci configuration, and not for production', async () => {
      const files = {
        ...SAFE,
        'apps/api/.env.ci': 'DB_DATABASE=@test\n',
        'apps/api/.env.production': 'DB_DATABASE=@dev\n',
      };
      const at = await environment(files, {}, 'test');
      const [production, ci] = ['dev', 'test'].map((name) => ({
        ...at,
        DB_DATABASE: join(root, `${name}.sqlite`),
      }));
      await run(production, {}, 'test', 'production');
      expect(users('dev.sqlite')).toBe('2');
      await run(ci, {}, 'test', 'ci');
      expect(users('test.sqlite')).toBe('0');
    });
  });
});
