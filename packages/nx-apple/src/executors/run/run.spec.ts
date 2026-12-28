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
    expect(warn.mock.lastCall?.[0]).toContain("Look in it's/.build, or");
    // Nx stores nothing now, so what's there is as new as in the build folder.
    warn.mockClear();
    const isElsewhere = options.command === 'make';
    expect(await build({ cache: false })).toEqual({ success: true });
    expect(await read("it's/debug/tool")).toBe(isElsewhere ? undefined : 'v2');
    expect(await read("it's/release/tool")).toBe(
      isElsewhere ? undefined : 'v2',
    );
    expect(warn).toHaveBeenCalledTimes(isElsewhere ? 1 : 0);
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
      /Xcode put no products in .* such as `SYMROOT` in/,
    );
    const own = { ...none, unknown: 'it has its own command' };
    await run({ command: 'make', products: own }, context(), passes);
    expect(warn.mock.lastCall?.[0]).toContain(
      'Look where your own command or settings put them.',
    );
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
