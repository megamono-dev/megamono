import { createRequire } from 'node:module';
import { nxRequire } from './nx-require';
import { ownBuildReason } from './own-build';

vi.mock('./nx-require', { spy: true });

/** What `targetDefaults` with a pattern does in a version of Nx. */
const reasonIn = (version: string) => {
  const real = createRequire(__filename);
  vi.mocked(nxRequire).mockReturnValue({
    folder: '',
    require: ((id: string) =>
      id === './package.json' ? { version } : real(id)) as NodeJS.Require,
  });
  return ownBuildReason('build', { outputs: ['x'] }, __dirname, {
    'b*': { outputs: ['dist'] },
  })?.because;
};

it('counts a pattern in targetDefaults from Nx 19.5', () => {
  for (const version of ['18.3.5', '19.4.4'])
    expect(reasonIn(version)).toBeUndefined();
  for (const version of ['19.5.0', '19.8.14', '20.1.0', '24.2.1'])
    expect(reasonIn(version)).toContain('nx.json');
});
