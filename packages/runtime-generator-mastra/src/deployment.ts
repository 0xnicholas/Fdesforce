/**
 * The deployment shape the generated app and the topology fragment must agree on.
 *
 * These constants are the join between two artifacts the build emits separately
 * (`generateApp` and `generateTopology`): the port the app listens on, the volume
 * it persists to, the file inside that volume, and the command that migrates it
 * before the app starts. A value that appears in one artifact and is re-typed in
 * the other is a deployment that comes up and then cannot serve.
 */

/**
 * The process the image starts, and the command the topology declares for it.
 * One constant, because the Dockerfile's `CMD` and the deployment manifest must
 * start the same program — a deployer that runs `command` from the Compose file is
 * not supposed to guess from the image.
 */
export const APP_ENTRYPOINT: ReadonlyArray<string> = ['node', '--experimental-strip-types', 'src/index.ts'];

/** Container port the runtime app listens on. The ingress mapping is the renderer's (#32). */
export const APP_PORT = 4111;

/** Bundle-relative directory of the generated tree; also the image build context. */
export const APP_DIR = 'mastra-app';

/**
 * The runtime family and language this generator emits.
 *
 * Two artifacts report them and must not disagree: the generator's own identity
 * (what emitted the tree) and the `runtime` descriptor in `runtime-info` (what
 * this app is). A single pair of constants is what keeps the handshake's
 * `runtime_family_mismatch` check meaningful rather than self-satisfying.
 */
export const RUNTIME_FAMILY = 'mastra';
export const RUNTIME_LANGUAGE = 'typescript' as const;

/** The runtime state store volume and where it is mounted inside the app. */
export const STATE_VOLUME = 'mastra-state';
export const STATE_MOUNT_PATH = '/app/state';
export const STATE_DB_PATH = `${STATE_MOUNT_PATH}/mastra.db`;

/** The job that migrates the state store before the app starts (contract §9.2). */
export const MIGRATE_JOB = 'runtime-migrate';
export const STATE_MIGRATION_STEP = 'runtime-state';
export const MIGRATE_ENTRYPOINT: ReadonlyArray<string> = ['node', '--experimental-strip-types', 'src/migrate.ts'];

/** The platform-owned component the runtime app depends on. Composed by the platform (#32). */
export const CONTEXT_SERVICE_COMPONENT = 'context-service';

/**
 * Liveness probe: the process is alive. It answers even when the startup handshake
 * failed, because a container that cannot report *why* it is not ready is a
 * container nobody can debug (#30).
 */
export const LIVENESS_PATH = '/healthz';

/**
 * Readiness probe: the startup handshake passed, so the Run API serves. This is the
 * probe the topology checks and the orchestrator routes on, because "the process
 * started" and "this deployment can serve a Run" are different claims (§9.3).
 */
export const READY_PATH = '/readyz';

/**
 * The exec-form probe a renderer runs inside the container to answer "is this app
 * ready?". It uses only what the image has — Node, which is the entrypoint's
 * runtime — and the port the topology declares.
 *
 * The renderer cannot infer this from the image (§8.1): a Compose health gate needs
 * a command, and a command guessed from the image's name is a container that never
 * turns healthy. So the fragment that owns the app owns its probe.
 */
export const READY_PROBE: ReadonlyArray<string> = [
  'node',
  '-e',
  `fetch('http://127.0.0.1:${APP_PORT}${READY_PATH}').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))`,
];

/** How a deployment asks the app what it is and what it can do (`runtime-info` v1.3). */
export const RUNTIME_INFO_PATH = '/v1/runtime-info';

/**
 * The environment variables the deployment injects for identity (#29). Named here
 * because two artifacts have to agree on them: the emitted `runtime/config.ts` reads
 * them, and the emitter's documentation and the A8 case describe them. A wrong name
 * in either place is a deployment that boots and then refuses every Run.
 */
export const IDENTITY_ENV = {
  /** `fde://<deployment_id>` is the `iss`; the contract schema pins `dep_<ulid>`. */
  deploymentId: 'FDE_DEPLOYMENT_ID',
  /** Path to the mounted static identity profile. */
  configPath: 'FDE_IDENTITY_CONFIG',
  /** The same profile inline, for a run with no mount. */
  configJson: 'FDE_IDENTITY_CONFIG_JSON',
  /** The `mastra-app` issuer key, PKCS#8 PEM, ES256. */
  signingKeyPem: 'FDE_SIGNING_KEY',
  /** A mounted PEM; wins over the inline key. */
  signingKeyFile: 'FDE_SIGNING_KEY_FILE',
} as const;

/**
 * The Environment-scoped identity source as the deployment delivers it (§4.3): the
 * customer store entry, and the file it is mounted at. The profile names the subjects
 * a Run runs as, so it is deploy data — like the key, it travels by mount and never
 * through the bundle or an `Environment.values` entry.
 */
export const IDENTITY_PROFILE_SECRET = { store: 'customer', key: 'fde/identity-profile' } as const;
export const IDENTITY_PROFILE_MOUNT_PATH = '/run/secrets/identity-profile';

/**
 * The `mastra-app` issuer's private key as the deployment delivers it (§5.4): the
 * customer secret store entry, and the file the secret is mounted at. The catalog
 * name is the one `fde install keys` writes, so the key the installer generates is
 * the key this fragment claims — a name that drifts is a deployment that boots with
 * no signing key and refuses every Run.
 */
export const SIGNING_KEY_SECRET = { store: 'customer', key: 'fde/execution-context-signing-key' } as const;
export const SIGNING_KEY_MOUNT_PATH = '/run/secrets/execution-context-signing-key';

/**
 * The environment variables that carry the model endpoint and its secret (§9.3,
 * `docs/runtime-adapter.md` §7.2). The Model Profile pins *what* the model is; the
 * deployment says *where* it is. Named here for the same reason `IDENTITY_ENV` is:
 * the emitted `runtime/config.ts` reads them and the deployment has to inject them,
 * so one wrong name is a Run that cannot reach a model.
 *
 * They are a deployment value, not a build input: an address baked into a signed
 * artifact is a bundle that cannot move between Environments, and a key baked into
 * one is a secret in a build artifact. A CI deployment injects a deterministic
 * endpoint with the same names a customer deployment injects the real one (#42),
 * which is why the Run smoke can prove the whole path without a vendor.
 */
export const MODEL_ENV = {
  /** OpenAI-compatible base URL the pinned provider answers at. */
  baseUrl: 'FDE_MODEL_BASE_URL',
  /** The secret that opens it, injected from the customer secret store. */
  apiKey: 'FDE_MODEL_API_KEY',
} as const;

/**
 * Settings that must reach the app by injection, never through `Environment.values`:
 * `runtime/topology.ts` refuses a build that puts one there.
 *
 * The reason is §5.4 and the reason for §5.4: an `Environment.values` entry is
 * rendered into the topology artifact, which is signed and shipped — so a private key
 * there would be a key in the Bundle, a subject list would be deploy data in a build
 * artifact, and a model secret would be a credential in one. `FDE_DEPLOYMENT_ID` is
 * in the list for a different reason: the renderer derives it from the deployment,
 * rather than an author choosing one.
 *
 * `MODEL_ENV.baseUrl` is deliberately *not* here. Where a model answers is an
 * Environment-level address, not a secret, and `Environment.values` is where an
 * address belongs; the secret beside it is not.
 */
export const INJECTED_AT_DEPLOY: ReadonlyArray<string> = [
  IDENTITY_ENV.deploymentId,
  IDENTITY_ENV.configPath,
  IDENTITY_ENV.configJson,
  IDENTITY_ENV.signingKeyPem,
  IDENTITY_ENV.signingKeyFile,
  MODEL_ENV.apiKey,
];

/**
 * Environment variables the generated app owns, with the values the topology sets.
 * One table, so the guard against an Environment redefining one of them and the
 * `env` entries the topology emits cannot disagree.
 */
export const RESERVED_ENV = {
  FDE_STATE_STORE_PATH: STATE_DB_PATH,
  NODE_ENV: 'production',
} as const;
