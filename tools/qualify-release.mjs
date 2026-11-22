import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pnpm = (args, env = {}) =>
  execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
const nx = (...args) => pnpm(['exec', 'nx', ...args, '--output-style=stream']);

const phase = process.env.MEGAMONO_QUALIFY_PHASE ?? 'all';
if (!['all', 'checks', 'consumers'].includes(phase))
  throw new Error('MEGAMONO_QUALIFY_PHASE must be all, checks, or consumers.');

if (phase !== 'consumers') {
  pnpm(['run', 'tooling:check']);
  pnpm(['run', 'tooling:test']);
  pnpm(['run', 'security:audit']);
  pnpm(['run', 'release:check']);
  pnpm(['run', 'release:test']);
  // Generators delegate to other packed workspace packages at runtime. Finish
  // every build before tests load those packages from a clean checkout.
  nx('run-many', '-t', 'build');
  nx('run', 'megamono:check');
  nx('run', 'megamono-docs:validate');
  nx('run-many', '-t', 'lint', 'test');
}

// next releases exercise public npm consumers after publication. Stable releases
// retain the full pre-publication gate, and the standalone workflow is unchanged.
if (phase === 'checks') process.exit(0);

// Keep local first-publication and subsequent OIDC releases on the same gates.
for (const target of [
  'nx-apple:e2e-local-registry',
  'nx-cargo:e2e-local-registry',
  'nx-cloudflare:e2e-local-registry',
  'nx-extension:e2e-local-registry',
  'nx-extension:e2e-mixed-npm',
  '@megamono/cli:e2e-local-packages',
  '@megamono/cli:e2e-ephemeral-survey',
  '@megamono/plugin:e2e-collections-local-registry',
  '@megamono/plugin:e2e-integration-consumer',
  '@megamono/plugin:e2e-prismark-consumer',
  '@megamono/plugin:e2e-governance',
  '@megamono/plugin:e2e-adoption-policy-consumer',
  '@megamono/plugin:e2e-web-scaffold',
  '@megamono/plugin:e2e-expo-consumer',
  '@megamono/plugin:e2e-expo-default-consumer',
  '@megamono/plugin:e2e-convert-local-registry',
  '@megamono/plugin:e2e-nx-compatibility',
  'nx-nativephp:e2e-php-consumer',
  'create-megamono:e2e-selection-matrix-local-registry',
])
  nx('run', target, '--skip-nx-cache');

pnpm(
  [
    'exec',
    'nx',
    'run',
    'create-megamono:e2e-selection-matrix-local-registry',
    '--skip-nx-cache',
    '--output-style=stream',
  ],
  {
    MEGAMONO_MATRIX_CASES: 'web-npm,api,web-tailwind,web-panda,web-stylex',
    MEGAMONO_MATRIX_VERIFY: 'build',
  },
);
pnpm(['run', 'packages:check-exports']);
