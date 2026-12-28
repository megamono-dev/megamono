import type { ExecutorContext } from '@nx/devkit';
import { logger } from '@nx/devkit';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import run from './run';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nx-apple-run-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
const context = () => ({ root, cwd: root }) as ExecutorContext;
const put = async (path: string, source: string) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), source);
};
const read = (path: string) =>
  readFile(join(root, path), 'utf8').catch(() => undefined);
const swift = '{configuration}/tool';
const products = { from: "it's/.build", to: "it's", files: [swift] };

describe('the run executor', () => {
  it('runs a command with nx:run-commands, then copies what it built', async () => {
    await put(
      'write.cjs',
      "require('fs').writeFileSync(process.argv[2], 'v1')",
    );
    await put("it's/.build/debug/x", '');
    const command = `node write.cjs "it's/.build/debug/tool"`;
    expect(
      await run(
        // Nx adds the last two from the schema.
        { command, products, parallel: true, __unparsed__: [] },
        context(),
      ),
    ).toMatchObject({ success: true });
    expect(await read("it's/debug/tool")).toBe('v1');
  });

  it('passes on the options and leaves the products alone after a failure', async () => {
    await put("it's/.build/debug/tool", 'v2');
    await put("it's/debug/tool", 'v1');
    const commands = vi.fn(async () => ({ success: false }));
    const options = {
      command: "swift 'it'\\''s/.build'",
      args: ['-v'],
      __unparsed__: ['-q'],
    };
    expect(await run({ ...options, products }, context(), commands)).toEqual({
      success: false,
    });
    expect(commands).toHaveBeenCalledWith(options, context());
    expect(await read("it's/debug/tool")).toBe('v1');
  });

  const passes = async () => ({ success: true });
  const command = "swift build --scratch-path 'it'\\''s/.build'";
  const heard = (level: 'error' | 'warn') =>
    vi.spyOn(logger, level).mockImplementation(() => undefined);

  it("stops at a command of the project's own that builds where Nx puts products back", async () => {
    const error = heard('error');
    const commands = vi.fn(passes);
    const options = {
      command: "swift build --scratch-path 'it'\\''s'",
      products,
    };
    expect(await run(options, context(), commands)).toEqual({ success: false });
    expect(commands).not.toHaveBeenCalled();
    expect(error.mock.lastCall?.[0]).toContain("build in it's/.build");
  });

  it.each([
    [{ command: 'make' }, 'its own command'],
    [{ command, args: '--scratch-path x' }, '--scratch-path'],
    [{ command, __unparsed__: ['--arch', 'x86_64'] }, '--arch'],
    // These build release too.
    [{ command, __unparsed__: ['-vc', 'release'] }, '-vc'],
    [{ command, __unparsed__: ['-c', 'Release'] }, '-c Release'],
    [{ command, args: '-c "release"' }, '-c "release"'],
    [{ command, args: '-c $CONFIGURATION' }, '-c $CONFIGURATION'],
    [{ command, configuration: 'release', triple: 'x' }, '--triple=x'],
    // These don't build every product.
    [{ command, __unparsed__: ['--product', 'Dyn'] }, '--product'],
    [{ command, __unparsed__: ['--show-bin-path'] }, '--show-bin-path'],
    [
      { command, args: '-c release', forwardAllArgs: false },
      '`forwardAllArgs` is false',
    ],
    [
      { command, products: { ...products, unknown: 'project.json sets it' } },
      'project.json sets it',
    ],
  ])('leaves no old product for Nx to store after %j', async (options, why) => {
    const warn = heard('warn');
    for (const configuration of ['debug', 'release']) {
      await put(`it's/.build/${configuration}/tool`, 'v2');
      await put(`it's/${configuration}/tool`, 'v1');
    }
    const target = { cache: true, outputs: ['{workspaceRoot}'] };
    const build = (target: object) =>
      run(
        { products, ...options },
        { ...context(), target } as unknown as ExecutorContext,
        passes,
      );
    expect(await build(target)).toEqual({ success: true });
    expect(await read("it's/debug/tool")).toBeUndefined();
    expect(await read("it's/release/tool")).toBeUndefined();
    expect(warn.mock.lastCall?.[0]).toContain(why);
    const place =
      options.command === 'make'
        ? 'Look where your own command puts them.'
        : 'args' in options && options.args === '--scratch-path x'
          ? 'Look in x.'
          : undefined;
    expect(warn.mock.lastCall?.[0]).toContain(
      place ?? "Look in it's/.build, or",
    );
    // Nx stores nothing now, so what could be new is there.
    for (const configuration of ['debug', 'release'])
      await put(`it's/${configuration}/tool`, 'v1');
    warn.mockClear();
    expect(await build({ cache: false })).toEqual({ success: true });
    const expected = place ? undefined : 'v2';
    expect(await read("it's/debug/tool")).toBe(expected);
    expect(await read("it's/release/tool")).toBe(expected);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.lastCall?.[0]).toContain(
      place ??
        // It builds everything for debug then, so that's as new as it gets.
        `didn't change them: ${
          '__unparsed__' in options && options.__unparsed__[0] === '--arch'
            ? ''
            : "it's/debug/tool, "
        }it's/release/tool`,
    );
  });

  it.each<[string[], object, string | undefined]>([
    [['--arch', 'x86_64'], {}, 'release'],
    [['--arch=x86_64', '-c', 'release'], {}, 'debug'],
    [['--product', 'tool'], {}, 'debug, release'],
    [['--show-bin-path'], {}, 'debug, release'],
    [['--arch', 'x86_64', '--product', 'tool'], {}, 'debug, release'],
    // The command can have a --product of its own.
    [
      ['--arch', 'x86_64'],
      { unknown: 'project.json sets `command` for it' },
      'debug, release',
    ],
    [
      ['--arch', 'x86_64'],
      { unknown: 'project.json sets `--arch` for it' },
      'release',
    ],
  ])(
    'names only what could be older after a repeat with %j and %j',
    async (args, more, older) => {
      const warn = heard('warn');
      for (const configuration of ['debug', 'release'])
        await put(`it's/.build/${configuration}/tool`, 'v1');
      await run(
        { command, products: { ...products, ...more }, __unparsed__: args },
        context(),
        passes,
      );
      const names = older?.split(', ').map((name) => `it's/${name}/tool`);
      expect(warn.mock.lastCall?.[0].split('change them: ')[1]).toBe(
        names?.join(', '),
      );
    },
  );

  it('names a product for another processor', async () => {
    const warn = heard('warn');
    const files = ['*-*/{configuration}/tool'];
    for (const arch of ['arm64', 'x86_64'])
      await put(`it's/.build/${arch}-apple-macosx/debug/tool`, 'v1');
    const build = (...args: string[]) =>
      run(
        { command, products: { ...products, files }, __unparsed__: args },
        context(),
        passes,
      );
    await build('--arch', 'x86_64');
    expect(warn.mock.lastCall?.[0]).toMatch(
      /them: it's\/arm64-apple-macosx\/debug\/tool$/,
    );
    warn.mockClear();
    // SwiftPM up to 6.3 builds in another folder for several of them.
    await build('--arch', 'x86_64', '--arch=arm64');
    expect(warn.mock.lastCall?.[0]).toMatch(
      /them: it's\/arm64-apple-macosx\/debug\/tool, it's\/x86_64-apple-macosx\/debug\/tool$/,
    );
  });

  describe('with more than one --arch', () => {
    const older = 'arm64-apple-macosx/debug/tool';
    const newer = 'out/Products/Debug/tool';
    const files = [
      'out/Products/{Configuration}/tool',
      '*-*/{configuration}/tool',
    ];
    const build = (more: object = {}, cache = false) =>
      run(
        {
          command,
          products: { ...products, files },
          __unparsed__: ['--arch', 'arm64', '--arch', 'x86_64'],
          ...more,
        },
        { ...context(), target: { cache } } as unknown as ExecutorContext,
        passes,
      );
    const other =
      /could be in it's\/\.build\/apple\/Products, which isn't copied/;

    it('says nothing about what the newer build system built', async () => {
      const warn = heard('warn');
      await put(`it's/.build/${newer}`, 'v1');
      await build();
      expect(warn).not.toHaveBeenCalled();
      await put(`it's/.build/${older}`, 'v0');
      await build();
      expect(warn.mock.lastCall?.[0]).toMatch(
        /them: it's\/arm64-apple-macosx\/debug\/tool$/,
      );
    });

    it('says where the older one put them', async () => {
      const warn = heard('warn');
      await put("it's/.build/apple/Products/Debug/tool", 'v1');
      await build();
      expect(warn.mock.lastCall?.[0]).toContain("left nothing in it's");
      expect(warn.mock.lastCall?.[0]).toMatch(other);
      // Another version of Swift can have left one in either place.
      for (const file of [older, newer]) {
        await put(`it's/.build/${file}`, 'v0');
        await build();
        expect(warn.mock.lastCall?.[0]).toMatch(
          new RegExp(
            `change them: .*${file}.*\\. The new ones ${other.source}`,
          ),
        );
      }
      await build({}, true);
      expect(await read(`it's/${older}`)).toBeUndefined();
      expect(warn.mock.lastCall?.[0]).toMatch(other);
      // It didn't build there with these.
      for (const more of [
        { __unparsed__: ['--arch', 'arm64'] },
        { forwardAllArgs: false },
      ]) {
        warn.mockClear();
        await build(more);
        expect(warn.mock.calls.join()).not.toContain('apple/Products');
      }
    });
  });

  it.each<[object, string]>([
    [{ forwardAllArgs: false }, '`forwardAllArgs` is false'],
    [
      { command: undefined, commands: [{ command, forwardAllArgs: false }] },
      '`forwardAllArgs` is false',
    ],
    [
      { command: `${command} {args.x}` },
      'its command only takes some arguments',
    ],
    [
      {
        forwardAllArgs: false,
        products: { ...products, unknown: 'project.json sets `--arch` for it' },
      },
      'project.json sets `--arch` for it',
    ],
  ])('trusts no argument that Nx leaves out, with %j', async (more, why) => {
    const warn = heard('warn');
    for (const configuration of ['debug', 'release'])
      await put(`it's/.build/${configuration}/tool`, 'v1');
    for (const args of [
      ['--arch', 'x86_64'],
      ['-c', 'release', '--arch', 'x86_64'],
    ]) {
      await run(
        { command, products, __unparsed__: args, ...more },
        context(),
        passes,
      );
      expect(warn.mock.lastCall?.[0]).toBe(
        `These can be from an earlier build, because ${why} and this build didn't change them: it's/debug/tool, it's/release/tool`,
      );
    }
  });

  it('names the products that an unclear build left as they were', async () => {
    const warn = heard('warn');
    const files = [swift, '{configuration}/K.bundle'];
    const build = (...names: string[]) =>
      run(
        {
          command,
          products: { ...products, files },
          __unparsed__: ['--arch', 'x86_64', '-c', 'release'],
        },
        context(),
        async () => {
          for (const name of names) await put(`it's/.build/${name}`, 'v2');
          return { success: true };
        },
      );
    for (const name of ['debug/tool', 'debug/K.bundle/a/b'])
      await put(`it's/.build/${name}`, 'v1');
    await build('release/tool', 'debug/K.bundle/a/b');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.lastCall?.[0]).toMatch(
      /because `--arch` can .* didn't change them: it's\/debug\/tool$/,
    );
    expect(await read("it's/release/tool")).toBe('v2');
    // Nothing else is there now, so there's nothing to say.
    warn.mockClear();
    await build('release/tool', 'debug/tool', 'debug/K.bundle/a/b');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    [['--scratch-path', 'x'], 'x'],
    [['-v', '--scratch-path=x'], 'x'],
    [['--build-path', 'z'], 'z'],
  ])('copies nothing for %j', async (args, folder) => {
    const warn = heard('warn');
    await put("it's/.build/debug/tool", 'v1');
    await put("it's/debug/tool", 'v0');
    const build = (more: object) =>
      run(
        { command, products, __unparsed__: args, ...more },
        context(),
        passes,
      );
    await build({});
    expect(await read("it's/debug/tool")).toBeUndefined();
    expect(warn.mock.lastCall?.[0]).toContain(`Look in ${folder}.`);
    // Nx leaves the arguments out, so it did build in the usual folder.
    await build({ forwardAllArgs: false });
    expect(await read("it's/debug/tool")).toBe('v1');
  });

  it('copies a release build that was asked for', async () => {
    await put("it's/.build/debug", 'd');
    await put("it's/.build/release", 'r');
    const both = { ...products, files: ['{configuration}'] };
    for (const [args, name] of [
      [['-c', 'release'], 'release'],
      [['-c=release'], 'release'],
      [['--configuration', 'debug'], 'debug'],
      [['--configuration=release', '-v', '-Xswiftc', '-DX=1'], 'release'],
      [['-c', 'release', '--jobs=2', '--configuration=debug'], 'debug'],
    ] as const) {
      await run(
        { command, products: both, __unparsed__: [...args] },
        context(),
        passes,
      );
      expect(
        [await read("it's/debug"), await read("it's/release")].filter(Boolean),
      ).toEqual([name[0]]);
    }
  });

  it('reads arguments that Nx takes for itself once', async () => {
    await put("it's/.build/release/tool", 'r');
    const args = '--configuration=release';
    await run(
      { command, products, args, __unparsed__: [`--args=${args}`] },
      context(),
      passes,
    );
    expect(await read("it's/release/tool")).toBe('r');
  });

  it('reads options of project.json when others are typed too', async () => {
    await put("it's/.build/debug/tool", 'd');
    await put("it's/.build/release/tool", 'r');
    const target = { options: { command, configuration: 'release' } };
    await run(
      // Nx puts what someone types in the options too.
      { ...target.options, products, v: true, __unparsed__: ['-v'] },
      { ...context(), target } as unknown as ExecutorContext,
      passes,
    );
    expect(await read("it's/release/tool")).toBe('r');
    expect(await read("it's/debug/tool")).toBeUndefined();
  });

  it("fails when Nx would put anything into the tool's folder", async () => {
    const error = heard('error');
    const own = { outputs: ["{workspaceRoot}/it's/.build/out"] };
    expect(
      await run(
        { command, products },
        { ...context(), target: own } as ExecutorContext,
        passes,
      ),
    ).toEqual({ success: false });
    expect(error.mock.lastCall?.[0]).toContain('has outputs in');
  });

  it('says when the outputs leave out the products', async () => {
    const warn = heard('warn');
    await put("it's/.build/debug/tool", 'v2');
    for (const [outputs, isHeard] of [
      [['{projectRoot}/dist'], true],
      [['{workspaceRoot}/dist'], true],
      [["{workspaceRoot}/it's/debug/tool"], false],
      [[], true],
    ] as const) {
      warn.mockClear();
      await run(
        { command, products },
        {
          ...context(),
          target: { cache: true, outputs: [...outputs] },
        } as ExecutorContext,
        passes,
      );
      expect([outputs, warn.mock.calls.length > 0]).toEqual([outputs, isHeard]);
    }
  });

  it('says when Xcode built nothing that Nx can store', async () => {
    const warn = heard('warn');
    const none = { ...products, files: ['Build/Products/Debug/*.app'] };
    await run({ command, products: none }, context(), passes);
    expect(warn.mock.lastCall?.[0]).toMatch(
      /Xcode didn't list any products in .* Look in it's\/.build, or .* such as `SYMROOT` in/,
    );
    const own = { ...none, unknown: 'it has its own command' };
    await run({ command: 'make', products: own }, context(), passes);
    expect(warn.mock.lastCall?.[0]).toContain(
      'Look where your own command puts them.',
    );
  });

  it("copies what Xcode lists, even after a project's own command", async () => {
    const app = 'Build/Products/Debug/A.app';
    const xcode = { ...products, files: ['Build/Products/Debug/*.app'] };
    await run({ command: 'make', products: xcode }, context(), async () => {
      await put(`it's/.build/${app}/exe`, 'v1');
      await put(
        "it's/.build/Build/Intermediates.noindex/XCBuildData/a.xcbuilddata/manifest.json",
        JSON.stringify([`/x/it's/.build/${app}`]),
      );
      return { success: true };
    });
    expect(await read(`it's/${app}/exe`)).toBe('v1');
  });

  it("fails when the products can't be copied", async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    expect(
      await run(
        { command: '../.build', products: { ...products, from: '../.build' } },
        context(),
        async () => ({ success: true }),
      ),
    ).toEqual({ success: false });
  });
});
