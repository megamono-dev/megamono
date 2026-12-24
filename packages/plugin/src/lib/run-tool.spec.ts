// @vitest-environment node
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findTool, OFFLINE_ENVIRONMENT, runTool } from './run-tool.js';

let folder: string;
beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-run-tool-')));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function program(name: string, body: string): string {
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

describe('runTool', () => {
  it('returns what a program prints on either stream', async () => {
    const path = program('tool', 'echo one; echo two >&2');
    const outcome = await runTool(path, [], { cwd: folder });
    expect(outcome.status).toBe('ok');
    expect(outcome).toMatchObject({ output: expect.stringMatching(/one|two/) });
  });

  it('tells a missing program from one that fails', async () => {
    expect(await runTool('no-such-tool-here', [], { cwd: folder })).toEqual({
      status: 'missing',
    });
    expect(
      await runTool(program('fails', 'echo why; exit 3'), [], { cwd: folder }),
    ).toEqual({ status: 'failed', output: 'why' });
  });

  it('says a program failed when only the folder is gone', async () => {
    const outcome = await runTool(program('tool', 'echo 1'), [], {
      cwd: join(folder, 'gone'),
    });
    expect(outcome.status).toBe('failed');
  });

  it('answers in time when a program leaves another holding its output', async () => {
    const started = Date.now();
    const outcome = await runTool(
      program('hangs', '(sleep 30; echo late) & sleep 30'),
      [],
      { cwd: folder, timeout: 500 },
    );
    expect(outcome).toEqual({ status: 'timeout', seconds: 1 });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('passes arguments without a shell', async () => {
    const outcome = await runTool(
      program('echoes', 'printf "%s" "$1"'),
      ['$(touch pwned); `id`'],
      { cwd: folder },
    );
    expect(outcome).toEqual({ status: 'ok', output: '$(touch pwned); `id`' });
  });

  it('keeps tools from downloading what they check for', async () => {
    const outcome = await runTool(
      program('prints', 'echo "$COREPACK_ENABLE_NETWORK $GOPROXY $UV_OFFLINE"'),
      [],
      { cwd: folder, env: OFFLINE_ENVIRONMENT },
    );
    expect(outcome).toEqual({ status: 'ok', output: '0 off 1' });
  });
});

describe('findTool', () => {
  it('finds a program through its links, and skips what cannot run', () => {
    const real = program('real', 'exit 0');
    symlinkSync(real, join(folder, 'linked'));
    writeFileSync(join(folder, 'plain'), '');
    expect(findTool('linked', folder)).toBe(real);
    expect(findTool(real, '')).toBe(real);
    expect(findTool('plain', folder)).toBeUndefined();
    expect(findTool('real', 'relative:')).toBeUndefined();
  });
});
