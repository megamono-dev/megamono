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
const products = { from: "it's/.build", to: "it's", files: ['tool'] };

describe('the run executor', () => {
  it('runs a command with nx:run-commands, then copies what it built', async () => {
    await put(
      'write.cjs',
      "require('fs').writeFileSync(process.argv[2], 'v1')",
    );
    await put("it's/.build/x", '');
    const command = `node write.cjs "it's/.build/tool"`;
    expect(
      await run(
        // Nx adds the last two from the schema.
        { command, products, parallel: true, __unparsed__: [] },
        context(),
      ),
    ).toMatchObject({ success: true });
    expect(await read("it's/tool")).toBe('v1');
  });

  it('passes on the options and leaves the products alone after a failure', async () => {
    await put("it's/.build/tool", 'v2');
    await put("it's/tool", 'v1');
    const commands = vi.fn(async () => ({ success: false }));
    const options = { command: 'x', args: ['--a'], __unparsed__: ['-b'] };
    expect(await run({ ...options, products }, context(), commands)).toEqual({
      success: false,
    });
    expect(commands).toHaveBeenCalledWith(options, context());
    expect(await read("it's/tool")).toBe('v1');
  });

  it("stops at a command of the project's own that builds where Nx puts products back", async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const passes = async () => ({ success: true });
    const options = {
      command: "swift build --scratch-path 'it'\\''s'",
      products,
    };
    expect(await run(options, context(), passes)).toEqual({ success: true });
    await put("it's/tool", 'v1');
    expect(await run(options, context(), passes)).toEqual({ success: false });
    expect(error.mock.lastCall?.[0]).toContain("build in it's/.build");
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
