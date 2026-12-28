import { createRequire } from 'node:module';
import { dirname } from 'node:path';

/** Loads what the installed Nx uses itself, and says where Nx is. */
export function nxRequire(): { require: NodeJS.Require; folder: string } {
  const list = createRequire(__filename).resolve('nx/executors.json');
  return { require: createRequire(list), folder: dirname(list) };
}
