import { randomUUID } from 'node:crypto';
import { rustState } from './rust-state';

// Nx takes a command that fails as an answer that never changes. So when this
// can't be sure, it prints something new, and nothing comes from the cache.
let state: string;
try {
  state = rustState(process.cwd());
} catch (error) {
  state = `${randomUUID()} ${(error as Error).message}`;
}
process.stdout.write(`${state}\n`);
