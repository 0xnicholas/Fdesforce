import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import { parse as parseYaml } from 'yaml';

/**
 * Read a rendered Compose file back into the deployment it describes.
 *
 * `renderCompose` (`@fde/bundle`) is the one writer of `deploy/compose.yaml`; this is
 * the reader that has to agree with it, and nothing else. It is deliberately narrow:
 * v0's renderer emits one shape (array commands, `depends_on` conditions, named
 * volumes plus relative bind mounts, `${NAME:?}` secrets), and anything outside that
 * shape is a manifest this runner refuses rather than guesses at. A Compose file is
 * an interface here, not a dialect to reimplement.
 *
 * Compose interpolates the file before any of this matters, so `${NAME}`, `${NAME:?}`
 * and `${NAME:-default}` are resolved against the environment the deployment is
 * provisioned with — and an unbound `${NAME:?}` is an error, exactly as it is for
 * `docker compose`.
 */

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

export type DependencyCondition = 'service_started' | 'service_healthy' | 'service_completed_successfully';

export interface ServiceDependency {
  service: string;
  condition: DependencyCondition;
}

/** A mount: a named volume the deployment creates, or a path Compose would bind. */
export type Mount =
  | { from: 'volume'; name: string; target: string; readOnly: boolean }
  | { from: 'path'; path: string; target: string; readOnly: boolean };

export interface DeploymentSecret {
  /** The Compose secret key (`secrets.<name>`). */
  name: string;
  /** Where the container sees it (`/run/secrets/…`). */
  target: string;
  /** The host file the deployment resolves it to. */
  file: string;
}

export interface PublishedPort {
  hostIp: string;
  hostPort: number;
  containerPort: number;
}

export interface DeploymentService {
  /** The composed service name (the deployment prefix is part of it). */
  name: string;
  /** The topology name the network alias carries; `undefined` for a service the fragment did not declare. */
  topologyName?: string;
  /** The image source this service runs, for a `build:` entry. Absolute, resolved against the manifest. */
  buildContext?: string;
  image?: string;
  command: string[];
  environment: Record<string, string>;
  secrets: DeploymentSecret[];
  volumes: Mount[];
  ports: PublishedPort[];
  dependsOn: ServiceDependency[];
  restart: string;
  /** `restart: "no"` — a one-shot job, which must exit before its dependents start. */
  oneShot: boolean;
}

export interface ComposeDeployment {
  /** The Compose project name (`name:`). */
  project: string;
  /** `x-fde-bundle`, the provenance the renderer stamps. */
  bundle: { solution: string; revision: number; deploymentId: string; profile: string; profileDigest: string };
  /** The manifest file this was read from; build contexts and bind mounts resolve against its directory. */
  file: string;
  services: DeploymentService[];
  /** Named volumes the deployment creates, keyed by their manifest key. */
  volumes: string[];
  /** Topology name → composed service name, from the network aliases. */
  topology: Map<string, string>;
}

const INTERPOLATION = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-?]([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/** Resolve Compose interpolation in one scalar, failing closed on an unbound `${NAME:?}`. */
export function interpolate(value: string, env: Record<string, string | undefined>): string {
  return value.replace(INTERPOLATION, (match, braced: string | undefined, modifier: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare ?? '';
    const current = env[name];
    const required = match.includes(':?') || match.includes('?');
    const withDefault = match.includes(':-') || (match.includes('-') && !required);

    if (current !== undefined && current !== '') return current;
    if (withDefault) return modifier ?? '';
    if (required) throw new ManifestError(`${name} is unbound: ${match} makes the deployment stop rather than start without it`);
    if (match.includes(':') && modifier !== undefined) return modifier;
    return current ?? '';
  });
}

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);

function stringScalar(value: unknown, where: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new ManifestError(`${where} must be a string, found ${JSON.stringify(value)}`);
}

function stringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) {
    throw new ManifestError(`${where} must be an array: the v0 renderer emits exec form, and a shell string is a command this runner does not re-parse`);
  }
  return value.map((entry, index) => stringScalar(entry, `${where}[${index}]`));
}

function resolvePath(base: string, path: string): string {
  return isAbsolute(path) ? path : resolve(base, path);
}

function parseMount(source: string, where: string): Mount {
  const parts = source.split(':');
  if (parts.length < 2 || parts.length > 3) {
    throw new ManifestError(`${where} is ${JSON.stringify(source)}, which is not \`source:target[:ro]\``);
  }
  const [from, target, options] = parts as [string, string, string?];
  if (!target.startsWith('/')) throw new ManifestError(`${where} mounts at ${target}, which is not an absolute path`);
  const readOnly = options === 'ro';
  if (options !== undefined && !readOnly) throw new ManifestError(`${where} carries the mount option ${JSON.stringify(options)}; v0 renders \`ro\` and nothing else`);

  // Compose's own rule: anything with a path separator is a host path; a bare name is
  // a volume the runtime creates.
  if (from.includes('/') || from.startsWith('.')) return { from: 'path', path: from, target, readOnly };
  return { from: 'volume', name: from, target, readOnly };
}

function parsePort(source: string, where: string): PublishedPort {
  const [hostIp, hostPort, containerPort] = source.split(':');
  if (hostIp === undefined || hostPort === undefined || containerPort === undefined) {
    throw new ManifestError(`${where} is ${JSON.stringify(source)}; v0 publishes \`ip:host:container\` and nothing else`);
  }
  const parsedHost = Number(hostPort);
  const parsedContainer = Number(containerPort);
  if (!Number.isInteger(parsedHost) || !Number.isInteger(parsedContainer)) {
    throw new ManifestError(`${where} is ${JSON.stringify(source)}, which does not name two ports`);
  }
  return { hostIp, hostPort: parsedHost, containerPort: parsedContainer };
}

const CONDITION = (value: unknown): DependencyCondition | undefined =>
  value === 'service_started' || value === 'service_healthy' || value === 'service_completed_successfully'
    ? value
    : undefined;

function parseDependencies(value: unknown, where: string): ServiceDependency[] {
  if (value === undefined) return [];
  if (!isNode(value)) throw new ManifestError(`${where} must be a mapping of service → { condition }`);
  return Object.entries(value)
    .map(([service, spec]) => {
      const declared = isNode(spec) ? spec['condition'] : undefined;
      const condition = CONDITION(declared);
      if (condition === undefined) {
        throw new ManifestError(`${where}.${service}.condition is ${JSON.stringify(declared)}; the renderer emits one of the three Compose conditions`);
      }
      return { service, condition };
    })
    .sort((left, right) => (left.service < right.service ? -1 : 1));
}

/** The topology name every service carries as a network alias (`docs/runtime-adapter.md` §8.1). */
function topologyAliasOf(service: Node): string | undefined {
  const networks = service['networks'];
  if (!isNode(networks)) return undefined;
  for (const network of Object.values(networks)) {
    const aliases = isNode(network) ? network['aliases'] : undefined;
    if (Array.isArray(aliases) && typeof aliases[0] === 'string') return aliases[0];
  }
  return undefined;
}

export interface ReadManifestInput {
  /** The rendered `deploy/compose.yaml`. */
  file: string;
  /** The environment the deployment is provisioned with (`${NAME:?}` / `${NAME}`, secret paths). */
  env?: Record<string, string | undefined>;
}

/** Parse + interpolate a rendered Compose manifest into the deployment it describes. */
export function readComposeManifest(input: ReadManifestInput): ComposeDeployment {
  const env = input.env ?? {};
  const base = dirname(resolve(input.file));
  const document = parseYaml(readFileSync(input.file, 'utf8')) as unknown;
  if (!isNode(document)) throw new ManifestError(`${input.file} is not a Compose manifest`);

  const provenance = document['x-fde-bundle'];
  if (!isNode(provenance)) throw new ManifestError(`${input.file} carries no x-fde-bundle provenance; it is not a bundle's Compose target`);
  const bundle = {
    solution: stringScalar(provenance['solution'], 'x-fde-bundle.solution'),
    revision: Number(provenance['revision']),
    deploymentId: stringScalar(provenance['deployment_id'], 'x-fde-bundle.deployment_id'),
    profile: stringScalar(provenance['profile'], 'x-fde-bundle.profile'),
    profileDigest: stringScalar(provenance['profile_digest'], 'x-fde-bundle.profile_digest'),
  };

  const servicesDocument = document['services'];
  if (!isNode(servicesDocument)) throw new ManifestError(`${input.file} declares no services`);

  const declaredSecrets = isNode(document['secrets']) ? document['secrets'] : {};
  const volumesDocument = isNode(document['volumes']) ? document['volumes'] : {};

  const topology = new Map<string, string>();
  const services: DeploymentService[] = [];

  for (const [name, raw] of Object.entries(servicesDocument)) {
    if (!isNode(raw)) throw new ManifestError(`services.${name} is not a mapping`);
    const where = `services.${name}`;

    const build = raw['build'];
    const image = raw['image'];
    const hasBuild = isNode(build);
    const hasImage = typeof image === 'string';
    if (hasBuild === hasImage) {
      throw new ManifestError(`${where} needs exactly one of build or image, found ${hasBuild && hasImage ? 'both' : 'neither'}`);
    }
    const buildContext = isNode(build) ? resolvePath(base, stringScalar(build['context'], `${where}.build.context`)) : undefined;

    const environment: Record<string, string> = {};
    if (isNode(raw['environment'])) {
      for (const [key, value] of Object.entries(raw['environment'])) {
        environment[key] = interpolate(stringScalar(value, `${where}.environment.${key}`), env);
      }
    }

    const secrets: DeploymentSecret[] = Array.isArray(raw['secrets'])
      ? raw['secrets'].map((entry, index) => {
          const source = typeof entry === 'string' ? entry : isNode(entry) ? entry['source'] : undefined;
          const target = isNode(entry) ? entry['target'] : undefined;
          const name_ = stringScalar(source, `${where}.secrets[${index}].source`);
          const declaration = declaredSecrets[name_];
          const file = isNode(declaration) ? declaration['file'] : undefined;
          if (file === undefined) throw new ManifestError(`${where} uses secret ${name_}, which the manifest does not declare with a file`);
          return {
            name: name_,
            target: typeof target === 'string' ? target : `/run/secrets/${name_}`,
            file: resolvePath(base, interpolate(stringScalar(file, `secrets.${name_}.file`), env)),
          };
        })
      : [];

    // Configuration refers to the container path; the process runs on this host, so
    // the path it is handed is the one the secret was resolved to.
    for (const [key, value] of Object.entries(environment)) {
      environment[key] = secrets.reduce((current, secret) => current.replaceAll(secret.target, secret.file), value);
    }

    const mounts = Array.isArray(raw['volumes'])
      ? raw['volumes'].map((entry, index) => parseMount(stringScalar(entry, `${where}.volumes[${index}]`), `${where}.volumes[${index}]`))
      : [];
    for (const mount of mounts) {
      if (mount.from === 'path') mount.path = resolvePath(base, mount.path);
      else if (!Object.hasOwn(volumesDocument, mount.name)) {
        throw new ManifestError(`${where} mounts volume ${mount.name}, which the manifest does not declare`);
      }
    }

    const ports = Array.isArray(raw['ports'])
      ? raw['ports'].map((entry, index) => parsePort(stringScalar(entry, `${where}.ports[${index}]`), `${where}.ports[${index}]`))
      : [];

    // `restart` is required: the renderer always writes it, and "absent" would mean
    // the runner had to decide whether a missing service is a job or a daemon.
    if (raw['restart'] === undefined) throw new ManifestError(`${where} declares no restart policy; the renderer states whether this is a one-shot job or a service`);
    const restart = stringScalar(raw['restart'], `${where}.restart`);
    const topologyName = topologyAliasOf(raw);
    if (topologyName !== undefined) topology.set(topologyName, name);

    services.push({
      name,
      ...(topologyName === undefined ? {} : { topologyName }),
      ...(buildContext === undefined ? {} : { buildContext }),
      ...(buildContext === undefined && typeof image === 'string' ? { image } : {}),
      command: stringArray(raw['command'], `${where}.command`),
      environment,
      secrets,
      volumes: mounts,
      ports,
      dependsOn: parseDependencies(raw['depends_on'], `${where}.depends_on`),
      restart,
      oneShot: restart === 'no',
    });
  }

  return {
    project: stringScalar(document['name'], 'name'),
    bundle,
    file: resolve(input.file),
    services,
    volumes: Object.keys(volumesDocument),
    topology,
  };
}
