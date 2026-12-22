import { readFileSync } from 'node:fs';
import type { RuntimePolicy } from './runtime-policy.js';

/** The policy this CLI version ships. Nothing fetches it at run time. */
export const RUNTIME_POLICY: RuntimePolicy = JSON.parse(
  readFileSync(new URL('../../compatibility.json', import.meta.url), 'utf8'),
).runtimePolicy;
