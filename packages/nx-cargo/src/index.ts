import { rustCheck } from './lib/doctor-check-rust.js';
import type { DoctorCheck } from './lib/doctor-types.js';

export {
  collectCargoMetadata,
  createDependencies,
  createNodes,
  createNodesV2,
  dependenciesFromCargoMetadata,
  getCargoDiagnostics,
  projectsFromCargoMetadata,
} from './lib/cargo';
export type {
  CargoDiagnostic,
  CargoMetadata,
  CargoMetadataDependency,
  CargoMetadataPackage,
  CargoMetadataRecord,
  CargoMetadataRunner,
  CargoPluginOptions,
} from './lib/cargo';

/** What megamono doctor checks for these projects. */
export const doctorChecks: readonly DoctorCheck[] = [rustCheck];
