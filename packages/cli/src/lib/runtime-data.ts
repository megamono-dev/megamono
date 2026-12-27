import { readFileSync } from 'node:fs';
import type { RuntimePolicy } from './runtime-policy.js';

const compatibility = JSON.parse(
  readFileSync(new URL('../../compatibility.json', import.meta.url), 'utf8'),
);

/** The policy this CLI version ships. Nothing fetches it at run time. */
export const RUNTIME_POLICY: RuntimePolicy = compatibility.runtimePolicy;

/** The versions that a repository can have before it adopts Megamono. */
export const ADOPTION_TOOLCHAINS: Readonly<
  Record<'nx' | 'typescript', string>
> = compatibility.adoptionToolchains;
