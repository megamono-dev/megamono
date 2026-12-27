import { builtFiles, tauriFiles } from './build-outputs';
import type { CargoMetadataPackage } from './cargo';

const pkg = (...targets: CargoMetadataPackage['targets']) =>
  ({ name: 'my-app', targets }) as CargoMetadataPackage;
const app = pkg(
  { name: 'my-app', kind: ['bin'] },
  // Older versions of Cargo say my-app here, and build libmy_app all the same.
  { name: 'my-app', kind: ['cdylib', 'staticlib', 'rlib'] },
  { name: 'integration', kind: ['test'] },
  { name: 'build-script-build', kind: ['custom-build'] },
);
const ROOT = '{workspaceRoot}/.nx/cargo/my-app';

describe('what a Cargo build finishes', () => {
  it.each([
    ['darwin', ['my-app', 'libmy_app.dylib', 'libmy_app.a']],
    ['linux', ['my-app', 'libmy_app.so', 'libmy_app.a']],
    [
      'win32',
      [
        'my-app.exe',
        ...['my_app.dll', 'my_app.dll.lib', 'libmy_app.dll.a'],
        ...['my_app.lib', 'libmy_app.a'],
      ],
    ],
  ])('names the files on %s', (host, files) => {
    expect(builtFiles(app, '.nx/cargo/my-app', {}, host)).toEqual(
      files.map((file) => `${ROOT}/debug/${file}`),
    );
  });

  it.each([
    [{ profile: 'dev' }, 'debug/my-app'],
    [{ profile: 'test' }, 'debug/my-app'],
    [{ profile: 'release' }, 'release/my-app'],
    [{ profile: 'bench' }, 'release/my-app'],
    [{ profile: 'dist' }, 'dist/my-app'],
    [
      { target: 'x86_64-pc-windows-msvc', profile: 'release' },
      'x86_64-pc-windows-msvc/release/my-app.exe',
    ],
    [
      { target: 'wasm32-unknown-unknown' },
      'wasm32-unknown-unknown/debug/my-app.wasm',
    ],
    [{ target: 'targets/board.json' }, 'board/debug/my-app'],
  ])('uses the folder and names for %j', (options, file) => {
    expect(
      builtFiles(
        pkg({ name: 'my-app', kind: ['bin'] }),
        '.nx/cargo/my-app',
        options,
        'linux',
      ),
    ).toEqual([`${ROOT}/${file}`]);
  });

  it('is nothing for a crate that only other crates use', () => {
    expect(
      builtFiles(pkg({ name: 'core', kind: ['lib'] }), '.nx/cargo/core', {}),
    ).toEqual([]);
  });

  it('is the app and its installers for Tauri', () => {
    expect(
      tauriFiles(
        pkg({ name: 'my-app', kind: ['bin'] }),
        '.nx/cargo/my-app',
        'darwin',
      ),
    ).toEqual([`${ROOT}/release/my-app`, `${ROOT}/release/bundle`]);
  });
});
