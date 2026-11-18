import { profileDigest } from '@fde/runtime-generator';
import type { RuntimeGenerateInput, RuntimeMigrationPlan } from '@fde/runtime-generator';
import type { RuntimeTopology } from '@fde/spec';

import {
  APP_DIR,
  APP_ENTRYPOINT,
  APP_PORT,
  CONTEXT_SERVICE_COMPONENT,
  IDENTITY_ENV,
  IDENTITY_PROFILE_MOUNT_PATH,
  IDENTITY_PROFILE_SECRET,
  INJECTED_AT_DEPLOY,
  MIGRATE_ENTRYPOINT,
  MIGRATE_JOB,
  READY_PATH,
  READY_PROBE,
  RESERVED_ENV,
  SIGNING_KEY_MOUNT_PATH,
  SIGNING_KEY_SECRET,
  STATE_MIGRATION_STEP,
  STATE_MOUNT_PATH,
  STATE_VOLUME,
} from './deployment.js';

/**
 * `generateTopology` and `generateMigrations` (`docs/runtime-adapter.md` §8, §12.2).
 *
 * The generator owns the runtime app, its state volume and its state migration.
 * context-service, the graph and audit volumes and the ingest job are the
 * platform's fragment (#32); this file must not name them as owned components —
 * `dependsOn` is the one place the runtime is allowed to *reference* them.
 *
 * Nothing here reads a clock, an environment value or the disk: the shape is a
 * pure function of the pinned build input, like the app tree it accompanies (A11).
 */

/** The non-secret configuration the app receives. Sorted, so two builds produce the same bytes. */
function appEnvironment(input: RuntimeGenerateInput): Array<{ name: string; value: string }> {
  const byName = (left: { name: string }, right: { name: string }): number =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0;

  const declared = Object.entries(input.environment.values ?? {})
    .map(([name, value]) => ({ name, value }))
    .sort(byName);

  for (const { name } of declared) {
    if (Object.hasOwn(RESERVED_ENV, name)) {
      throw new Error(
        `Environment ${input.environment.name} declares ${name}, which the generated app owns: the state store path and NODE_ENV are derived from the topology, not configured`,
      );
    }
    if (INJECTED_AT_DEPLOY.includes(name)) {
      throw new Error(
        `Environment ${input.environment.name} declares ${name} in values, but it is injected at deploy time (§5.4), not rendered into the topology: FDE_SIGNING_KEY/FDE_IDENTITY_CONFIG_JSON/FDE_MODEL_API_KEY would write a key, a subject list or a model secret into a signed artifact`,
      );
    }
  }

  const owned = [
    ...Object.entries(RESERVED_ENV).map(([name, value]) => ({ name, value })),
    // The signing key and the identity source arrive as mounted files and the app is
    // told where they are. The paths are configuration, not secrets; neither the key
    // nor the subjects appear here.
    { name: IDENTITY_ENV.signingKeyFile, value: SIGNING_KEY_MOUNT_PATH },
    { name: IDENTITY_ENV.configPath, value: IDENTITY_PROFILE_MOUNT_PATH },
    // The deployment's own identity, which no artifact can bake in: a release is
    // deployed per Environment and a token asserts one Deployment. `${NAME:?}` is
    // Compose's fail-closed interpolation — an unbound deployment stops rather than
    // running as nobody (`platform/context-service` uses the same spelling for its
    // maintenance token).
    { name: IDENTITY_ENV.deploymentId, value: '${FDE_DEPLOYMENT_ID:?}' },
  ];

  return [...declared, ...owned].sort(byName);
}

/**
 * The runtime-owned fragment of `BundleTopology` (§8.2).
 *
 * `metadata` carries the Profile's content address, not just its name, so the
 * renderer can prove the topology it renders belongs to the Profile the lock
 * pinned. `dependsOn: [context-service]` is a forward reference on purpose: the
 * platform composes the component that satisfies it, and the composed bundle is
 * where reference integrity is checked (§8.3).
 */
export function generateTopology(input: RuntimeGenerateInput): RuntimeTopology {
  return {
    apiVersion: 'fde.dev/v0',
    kind: 'RuntimeTopology',
    metadata: {
      profile: `${input.profile.metadata.name}@${input.profile.metadata.version}`,
      profileDigest: profileDigest(input.profile),
      generatorVersion: input.profile.spec.generator.version,
    },
    spec: {
      components: [
        {
          name: APP_DIR,
          role: 'runtime-app',
          image: { build: { context: APP_DIR, dockerfile: 'Dockerfile' } },
          ports: [{ name: 'http', containerPort: APP_PORT, expose: true }],
          volumes: [{ name: STATE_VOLUME, mountPath: STATE_MOUNT_PATH }],
          env: appEnvironment(input),
          // The image's `CMD`, restated so the deployment manifest says what starts
          // the container; compose does not read a Dockerfile for it.
          command: [...APP_ENTRYPOINT],
          healthCheck: { path: READY_PATH, port: APP_PORT, command: [...READY_PROBE] },
          dependsOn: [CONTEXT_SERVICE_COMPONENT],
          // The app's own issuer key (§5.4). The platform fragment binds the same
          // customer store key, so the composed bundle mounts it here and nowhere
          // else; context-service gets only the public half.
          secretRefs: [{ ...SIGNING_KEY_SECRET }, { ...IDENTITY_PROFILE_SECRET }],
          resources: { cpu: '1', memory: '1Gi' },
        },
      ],
      volumes: [
        {
          name: STATE_VOLUME,
          backup: true,
          description:
            'Runtime state store (libsql/SQLite): the Run registry, its SSE event log and the idempotency index. Never graph or audit.',
        },
      ],
      jobs: [
        {
          name: MIGRATE_JOB,
          owner: 'runtime',
          steps: [
            {
              id: STATE_MIGRATION_STEP,
              command: [...MIGRATE_ENTRYPOINT],
              runBefore: [APP_DIR],
            },
          ],
          volumes: [{ name: STATE_VOLUME, mountPath: STATE_MOUNT_PATH }],
          // The job and the app must open the same file; the app's own env is the
          // single source of that path (RESERVED_ENV), not a second literal here.
          env: [{ name: 'FDE_STATE_STORE_PATH', value: RESERVED_ENV.FDE_STATE_STORE_PATH }],
        },
      ],
      startupOrder: [MIGRATE_JOB, APP_DIR],
      secretBindings: [
        {
          secretRef: { ...SIGNING_KEY_SECRET },
          target: 'file',
          name: SIGNING_KEY_MOUNT_PATH,
          required: true,
        },
        // The static identity source (§4.3): mounted, never baked. `fde build` refuses
        // an Environment that carries it in `values`, and the app refuses a profile for
        // another Customer or Environment when it loads it.
        {
          secretRef: { ...IDENTITY_PROFILE_SECRET },
          target: 'file',
          name: IDENTITY_PROFILE_MOUNT_PATH,
          required: true,
        },
      ],
      deploymentNaming: {
        componentNameTemplate: 'fde-{{deployment_id}}-{{component}}',
        namespaceTemplate: 'fde-{{deployment_id}}',
      },
    },
  };
}

/**
 * The runtime-owned migration plan (§4.2): one forward-only step, run by the
 * `runtime-migrate` job. context-service's graph/audit migrations are the
 * platform's; a generator that emitted them would own a schema it does not use.
 *
 * `schemaVersion` is the Profile's, and `validate` has already refused a build
 * whose Environment selects a different one — so a migration that runs against a
 * store it was not written for is a build failure, not a startup surprise.
 */
export function generateMigrations(input: RuntimeGenerateInput): RuntimeMigrationPlan {
  return {
    steps: [
      {
        id: STATE_MIGRATION_STEP,
        owner: 'runtime',
        phase: 'runtime-state',
        reversible: false,
        command: [...MIGRATE_ENTRYPOINT],
        dependsOn: [],
        schemaVersion: input.profile.spec.capabilities.stateStore.schemaVersion,
      },
    ],
  };
}
