// Seam: the startup order the rendered manifest states, read as a graph (#41).
//
// §9.2's order is not asserted as a hard-coded list — it is asserted as the edges the
// bundle states, because those edges are what `docker compose up` obeys. A plan that
// happened to match the list while an edge was missing would prove nothing.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { planDeployment } from '../src/index.js';
import type { ComposeDeployment, DeploymentService } from '../src/index.js';
import { readManifest, renderBundle, serviceNamed, type RenderedBundle } from './support/bundle.js';

let bundle: RenderedBundle;

beforeEach(() => {
  bundle = renderBundle();
});
afterEach(() => bundle.cleanup());

const manifest = (): ComposeDeployment => readManifest(bundle);

const nameOf = (deployment: ComposeDeployment, topologyName: string): string =>
  serviceNamed(deployment, topologyName).name;

/** A copy of the deployment with one service's edges replaced, for the refusal cases. */
const withDependencies = (deployment: ComposeDeployment, service: string, dependencies: DeploymentService['dependsOn']): ComposeDeployment => ({
  ...deployment,
  services: deployment.services.map((entry) => (entry.name === service ? { ...entry, dependsOn: dependencies } : entry)),
});

describe('the startup plan', () => {
  it('puts every dependency before its dependents', () => {
    const deployment = manifest();
    const plan = planDeployment(deployment);
    const position = (topologyName: string): number => plan.order.indexOf(nameOf(deployment, topologyName));

    // §9.2's order, as edges: the platform migration before the service it prepares,
    // the runtime migration before the app, ingest and the app after the service they
    // call. Where independent work lands relative to other independent work is not an
    // order the manifest states, so it is not asserted.
    expect(position('migrate')).toBeLessThan(position('context-service'));
    expect(position('runtime-migrate')).toBeLessThan(position('mastra-app'));
    expect(position('context-service')).toBeLessThan(position('ingest'));
    expect(position('context-service')).toBeLessThan(position('mastra-app'));
    // Every service is planned exactly once.
    expect(plan.order).toHaveLength(deployment.services.length);
  });

  it('names the jobs that gate a component, and not the one that must not', () => {
    const deployment = manifest();
    const plan = planDeployment(deployment);

    // `migrate` gates context-service and `runtime-migrate` gates the app. `ingest`
    // is a job nobody waits for: §9.2 says it must not hold readiness.
    expect(plan.gating.sort()).toEqual([nameOf(deployment, 'migrate'), nameOf(deployment, 'runtime-migrate')].sort());
    expect(plan.gating).not.toContain(nameOf(deployment, 'ingest'));
  });

  it('refuses an edge to a service the manifest does not declare', () => {
    const deployment = manifest();
    const broken = withDependencies(deployment, nameOf(deployment, 'mastra-app'), [
      { service: 'external-cache', condition: 'service_started' },
    ]);

    expect(() => planDeployment(broken)).toThrow(/external-cache/);
  });

  it('refuses a cycle rather than hanging on a deployment that cannot start', () => {
    const deployment = manifest();
    const first = nameOf(deployment, 'context-service');
    const second = nameOf(deployment, 'mastra-app');
    const cycle = withDependencies(withDependencies(deployment, first, [{ service: second, condition: 'service_started' }]), second, [
      { service: first, condition: 'service_started' },
    ]);

    expect(() => planDeployment(cycle)).toThrow(/cycle/);
  });

  it('is deterministic: the same manifest plans the same order', () => {
    expect(planDeployment(manifest()).order).toEqual(planDeployment(manifest()).order);
  });
});
