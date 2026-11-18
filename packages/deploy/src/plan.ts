import type { ComposeDeployment, DeploymentService } from './compose.js';

/**
 * The startup order a rendered manifest states, read back as a graph.
 *
 * `depends_on` is the only place the order is written (`docs/runtime-contract.md`
 * §9.2): a component waits for what it depends on and for every job that must
 * `runBefore` it, and a one-shot job waits for whatever it declares it runs after.
 * The renderer derives those edges from the composed topology, so this module only
 * has to be faithful to the manifest — no runtime knowledge, no job names.
 */

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

export interface DeploymentPlan {
  /** Every service in an order that satisfies every `depends_on` edge. */
  order: string[];
  /** Jobs (`restart: "no"`) that a component waits to complete. */
  gating: string[];
  /** Composed service name → the service. */
  byName: Map<string, DeploymentService>;
}

/**
 * Kahn's algorithm over the manifest's edges, breaking ties by manifest order.
 *
 * A cycle is a deployment that cannot start at all, and an edge to a service the
 * manifest does not declare is a fragment that composed into a broken bundle — both
 * are refusals here rather than a start that hangs.
 */
export function planDeployment(deployment: ComposeDeployment): DeploymentPlan {
  const byName = new Map(deployment.services.map((service) => [service.name, service]));
  const remaining = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const service of deployment.services) remaining.set(service.name, service.dependsOn.length);
  for (const service of deployment.services) {
    for (const dependency of service.dependsOn) {
      if (!byName.has(dependency.service)) {
        throw new PlanError(`${service.name} waits on ${dependency.service}, which the manifest does not declare`);
      }
      const list = dependents.get(dependency.service) ?? [];
      list.push(service.name);
      dependents.set(dependency.service, list);
    }
  }

  const order: string[] = [];
  const ready = deployment.services.filter((service) => service.dependsOn.length === 0).map((service) => service.name);
  while (ready.length > 0) {
    // Manifest order, not alphabetical: the file is where the renderer wrote the
    // order it meant, and a runner that re-sorted would be a second opinion.
    const next = ready.shift() as string;
    order.push(next);
    for (const dependent of dependents.get(next) ?? []) {
      const outstanding = (remaining.get(dependent) ?? 1) - 1;
      remaining.set(dependent, outstanding);
      if (outstanding === 0) ready.push(dependent);
    }
  }

  if (order.length !== deployment.services.length) {
    const stuck = deployment.services.map((service) => service.name).filter((name) => !order.includes(name));
    throw new PlanError(`the manifest's depends_on graph has a cycle through ${stuck.join(', ')}`);
  }

  const gating = deployment.services
    .filter((service) => service.oneShot)
    .filter((service) => deployment.services.some((other) => other.dependsOn.some((edge) => edge.service === service.name)))
    .map((service) => service.name);

  return { order, gating, byName };
}
