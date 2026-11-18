/**
 * `@fde/deploy` — the single-node deployment, executed.
 *
 * `@fde/bundle` renders `deploy/compose.yaml`; this package reads that file back and
 * runs the deployment it describes as processes on one host, so the startup order,
 * the readiness semantics and the runtime-info handshake can be asserted against a
 * real bundle in CI without a container runtime (#41).
 *
 * Two rules keep it honest:
 *
 * - the manifest is the input, not a description of one: commands, environments,
 *   mounts, startup edges and secrets all come from the rendered file, so a bundle
 *   that composes wrong fails here too;
 * - the runner refuses what it cannot execute (a pinned image, a shell-form command,
 *   an unbound `${NAME:?}`, an unmet `depends_on`) instead of filling the gap with a
 *   default. A deployment that comes up in the runner and nowhere else is worse than
 *   one that does not come up at all.
 */
export { ManifestError, interpolate, readComposeManifest } from './compose.js';
export type {
  ComposeDeployment,
  DependencyCondition,
  DeploymentSecret,
  DeploymentService,
  Mount,
  PublishedPort,
  ReadManifestInput,
  ServiceDependency,
} from './compose.js';

export { PlanError, planDeployment } from './plan.js';
export type { DeploymentPlan } from './plan.js';

export { DeploymentError, startDeployment } from './deployment.js';
export type {
  DeploymentEvent,
  RunningDeployment,
  ServiceState,
  ServiceStatus,
  StartDeploymentInput,
} from './deployment.js';
