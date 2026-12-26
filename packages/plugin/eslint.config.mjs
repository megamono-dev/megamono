import baseConfig from '../../eslint.config.mjs';

export default [
  ...baseConfig,
  {
    files: ['**/*.json'],
    rules: {
      '@nx/dependency-checks': [
        'error',
        {
          ignoredFiles: [
            '{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}',
            '{projectRoot}/vitest.config.{js,ts,mjs,mts}',
            // This unpublished fixture uses the repository's Jest toolchain.
            '{projectRoot}/e2e/inferred-targets.e2e.mjs',
            // Runtime dependencies are installed only in the isolated Expo consumer.
            '{projectRoot}/e2e/expo-consumer.e2e.mjs',
            '{projectRoot}/e2e/expo-default-consumer.e2e.mjs',
          ],
          ignoredDependencies: [
            // Loaded from the consumer's root, and optional: ESLint refuses a
            // second copy of the plugin that their own config registers.
            '@nx/eslint-plugin',
            '@nx/expo',
            '@nx/js',
            '@nx/nest',
            '@nx/next',
            'nx',
            'typescript',
          ],
        },
      ],
    },
    languageOptions: {
      parser: await import('jsonc-eslint-parser'),
    },
  },
  {
    ignores: ['**/out-tsc'],
  },
  {
    files: [
      '**/package.json',
      '**/executors.json',
      '**/generators.json',
      '**/migrations.json',
    ],
    rules: {
      '@nx/nx-plugin-checks': 'error',
    },
    languageOptions: {
      parser: await import('jsonc-eslint-parser'),
    },
  },
];
