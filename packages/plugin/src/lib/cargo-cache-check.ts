import type { ProjectGraph } from '@nx/devkit';
import type { Diagnostic } from './diagnostics';
import { readNxSettings } from './nx-cache/location';

const EXECUTOR = '@megamono/nx-cargo:run';

/**
 * What the Cargo plugin adds to the inputs. The first covers the compiler and
 * the environment. The second is new every time, so nothing is ever repeated.
 */
const SAFE_INPUT = /print-rust-state|performance\.timeOrigin/;

type NamedInputs = Readonly<Record<string, unknown>>;

/** Whether an input is there, in the list itself or in an input it names. */
function hasSafeInput(
  inputs: unknown,
  named: NamedInputs,
  seen = new Set<string>(),
): boolean {
  if (!Array.isArray(inputs)) return false;
  return inputs.some((input: unknown) => {
    if (typeof input === 'object' && input !== null)
      return SAFE_INPUT.test(
        String((input as { runtime?: unknown }).runtime ?? ''),
      );
    if (typeof input !== 'string' || seen.has(input)) return false;
    seen.add(input);
    return hasSafeInput(named[input], named, seen);
  });
}

/**
 * Cargo tests and lints that Nx caches without the state of Rust in their
 * inputs. After a new compiler or other flags, Nx would repeat an old pass.
 */
export function cargoCacheFindings(
  root: string,
  graph: ProjectGraph,
): Diagnostic[] {
  let shared: NamedInputs | undefined;
  return Object.values(graph.nodes).flatMap(({ name, data }) =>
    Object.entries(data.targets ?? {}).flatMap(
      ([target, { executor, cache, inputs, options }]): Diagnostic[] => {
        if (executor !== EXECUTOR || cache !== true) return [];
        const command = options?.args?.[0];
        if (command !== 'test' && command !== 'clippy') return [];
        shared ??= (
          readNxSettings(root).merged as { namedInputs?: NamedInputs }
        ).namedInputs;
        if (hasSafeInput(inputs, { ...shared, ...data.namedInputs })) return [];
        return [
          {
            severity: 'warning',
            code: 'cargo-cache-inputs',
            path: data.root,
            subject: `${name}:${target}`,
            message: `${name}:${target} is cached, but its inputs leave out the Rust compiler and its flags. Nx can repeat a pass from before they changed. Take cache and inputs for this target out of nx.json and the project's own files, so that @megamono/nx-cargo sets both.`,
          },
        ];
      },
    ),
  );
}
