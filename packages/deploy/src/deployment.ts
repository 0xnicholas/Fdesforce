import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { parseBundleTopology } from '@fde/spec';

import { ManifestError, readComposeManifest } from './compose.js';
import type { ComposeDeployment, DeploymentService, Mount } from './compose.js';
import { planDeployment } from './plan.js';
import type { DeploymentPlan } from './plan.js';

/**
 * The single-node deployment, executed without a container runtime (#41).
 *
 * The bundle's Compose file is the deployment: this reads the same file
 * `docker compose up` reads, and runs each service's declared command with the
 * declared environment, the declared mounts and the declared startup edges, as
 * processes on this host. What it does not do is Docker's job: there is no image
 * build, no NAT and no cgroup. A `build:` context is staged from the source tree the
 * image would copy (the bundle carries the runtime app; the platform's delivery
 * carries context-service), a published port map is recorded but the process listens
 * on its container port, and named volumes become directories under one data root.
 *
 * That makes the seam assertable in CI without a daemon, and the assertions are the
 * ones §9.2 is about: migrations complete, context-service is ready before anything
 * calls it, ingest does not hold readiness, and the app's handshake passes against a
 * real context-service. A runner that guessed at the order would prove nothing, so
 * every start checks the `depends_on` edge it is about to cross.
 */

export class DeploymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeploymentError';
  }
}

export type ServiceStatus = 'pending' | 'running' | 'ready' | 'exited' | 'failed';

export interface ServiceState {
  name: string;
  topologyName?: string;
  oneShot: boolean;
  status: ServiceStatus;
  exitCode?: number | null;
}

export interface DeploymentEvent {
  service: string;
  kind: 'started' | 'ready' | 'exited' | 'failed';
  at: number;
  exitCode?: number | null;
}

export interface StartDeploymentInput {
  /** The bundle directory (`fde build --out`). */
  bundleDir: string;
  /** The deployment's environment: `${NAME:?}`, secret host paths, and the ids a token asserts. */
  env?: Record<string, string | undefined>;
  /**
   * Image sources for build contexts the bundle does not carry, keyed by the build
   * context's directory name (`context-service`). The platform's delivery supplies
   * these until the release chain pins image digests (#33); the bundle carries its
   * own runtime app.
   */
  sources?: Record<string, string>;
  /**
   * A pinned `node_modules` for a build context, keyed the same way. The image runs
   * `npm install`; an offline runner borrows the tree the Runtime Profile pins.
   */
  moduleSources?: Record<string, string>;
  /** Scratch directory for staged sources and named volumes. Defaults to a temp dir. */
  workDir?: string;
  /** Interpreter a `python`/`python3` command runs as (the service's venv). */
  python?: string;
  /**
   * Per-service environment applied last, keyed by topology name.
   *
   * A container resolves its peers through the bundle network (`http://context-service:8011`);
   * on this host a name is not an address, so a deployment being run outside Docker
   * has to say which local address that peer is. This is the one place the runner
   * accepts a value the manifest does not carry, and it exists because the alternative
   * is DNS the runner cannot provide.
   */
  envOverrides?: Record<string, Record<string, string>>;
  /** Budget for a component to answer its readiness probe. */
  readinessTimeoutMs?: number;
  probeIntervalMs?: number;
}

export interface RunningDeployment {
  /** The manifest this deployment was read from, and the plan derived from it. */
  readonly manifest: ComposeDeployment;
  readonly plan: DeploymentPlan;
  /** Start one service; throws when a `depends_on` edge has not been satisfied. */
  start(service: string): Promise<void>;
  /** Wait for a job to exit 0, or for a component's readiness probe to answer 200. */
  wait(service: string): Promise<void>;
  state(service: string): ServiceState;
  /** The accumulated stdout/stderr of one service (all of it, for a failed job). */
  output(service: string): string;
  /** The topology name → the URL its readiness probe answered on. */
  url(topologyName: string): string;
  /** What happened, in order: so a test can assert the startup order was observed. */
  events(): DeploymentEvent[];
  stop(): Promise<void>;
}

interface HealthProbe {
  path: string;
  port: number;
}

interface Running {
  state: ServiceState;
  child?: ChildProcess;
  output: string[];
  /** The readiness probe the component declared, if it is a long-running service. */
  readiness?: HealthProbe;
}

/** What the image would copy: the source tree, without the local build debris. */
const STAGING_SKIP = new Set(['node_modules', '.venv', '__pycache__', 'data', '.pytest_cache', '.git']);

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function copySource(from: string, to: string): void {
  cpSync(from, to, {
    recursive: true,
    filter: (path) => !STAGING_SKIP.has(basename(path)),
  });
}

/**
 * The readiness probe a component declared, from the bundled topology.
 *
 * The Compose health check is an exec command (`node -e 'fetch(…)'`), which is right
 * for a container and useless on this host: the runner needs the path and the port,
 * and those are the topology's portable statement of the same check.
 */
function readinessProbesOf(bundleDir: string): Map<string, HealthProbe> {
  const file = join(bundleDir, 'deploy/bundle-topology.json');
  if (!existsSync(file)) throw new DeploymentError(`${file} is missing; the bundle is not the one fde build wrote`);
  const parsed = parseBundleTopology(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.ok) throw new DeploymentError(`${file} is not a valid BundleTopology: ${parsed.errors[0]?.message ?? 'unknown error'}`);
  const readinessProbes = new Map<string, HealthProbe>();
  for (const component of parsed.value.spec.components) {
    if (component.healthCheck !== undefined) {
      readinessProbes.set(component.name, { path: component.healthCheck.path, port: component.healthCheck.port });
    }
  }
  return readinessProbes;
}

/** The host directory a mount projects: a volume under the data root, or the bound path. */
function hostPathOf(mount: Mount, dataDir: string): string {
  if (mount.from === 'path') return mount.path;
  const path = join(dataDir, mount.name);
  mkdirSync(path, { recursive: true });
  return path;
}

export function startDeployment(input: StartDeploymentInput): RunningDeployment {
  const bundleDir = input.bundleDir;
  const env = input.env ?? {};
  const manifest = readComposeManifest({ file: join(bundleDir, 'deploy/compose.yaml'), env });
  const plan = planDeployment(manifest);
  const readinessProbes = readinessProbesOf(bundleDir);
  const readinessTimeoutMs = input.readinessTimeoutMs ?? 60_000;
  const probeIntervalMs = input.probeIntervalMs ?? 200;

  const workDir = input.workDir ?? mkdtempSync(join(tmpdir(), 'fde-deploy-'));
  const dataDir = join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });

  // Stage every image source once: two jobs and a component can share one context
  // (`migrate`, `ingest` and `context-service` are the same image).
  const stages = new Map<string, string>();
  const stageOf = (service: DeploymentService): string => {
    if (service.buildContext === undefined) {
      throw new DeploymentError(`${service.name} runs a pinned image (${String(service.image)}); this runner executes image sources, not registries`);
    }
    const key = service.buildContext;
    const staged = stages.get(key);
    if (staged !== undefined) return staged;

    const name = basename(key);
    if (!existsSync(key) && input.sources?.[name] === undefined) {
      throw new DeploymentError(
        `${service.name}'s build context ${key} is not in the bundle, and no source was supplied for ${name}; stage the platform's image source next to the bundle`,
      );
    }
    const source = existsSync(key) ? key : (input.sources?.[name] as string);
    const target = join(workDir, 'sources', name);
    mkdirSync(join(workDir, 'sources'), { recursive: true });
    copySource(source, target);
    const modules = input.moduleSources?.[name];
    if (modules !== undefined) {
      // A reused workDir still holds the link the previous start staged.
      rmSync(join(target, 'node_modules'), { force: true });
      symlinkSync(modules, join(target, 'node_modules'), 'dir');
    }
    stages.set(key, target);
    return target;
  };

  /**
   * The composed service name for a name a caller gave.
   *
   * A topology name is what an operator knows (`context-service`), and the composed
   * name is what Compose knows (`fde-<deployment>-context-service`); the manifest
   * carries both (the network alias), so accepting either is not a guess.
   */
  const serviceName = (service: string): string => {
    if (running.has(service)) return service;
    const composed = manifest.topology.get(service);
    if (composed !== undefined && running.has(composed)) return composed;
    throw new DeploymentError(`${service} is not a service of this deployment`);
  };

  const running = new Map<string, Running>();
  const observed: DeploymentEvent[] = [];
  const record = (service: string, kind: DeploymentEvent['kind'], exitCode?: number | null): void => {
    observed.push({ service, kind, at: Date.now(), ...(exitCode === undefined ? {} : { exitCode }) });
  };

  for (const service of manifest.services) {
    running.set(service.name, {
      state: {
        name: service.name,
        ...(service.topologyName === undefined ? {} : { topologyName: service.topologyName }),
        oneShot: service.oneShot,
        status: 'pending',
      },
      output: [],
      ...(service.topologyName === undefined ? {} : { readiness: readinessProbes.get(service.topologyName) }),
    });
  }
  const stateOf = (service: string): ServiceState => {
    const entry = running.get(serviceName(service));
    if (entry === undefined) throw new DeploymentError(`${service} is not a service of this deployment`);
    return entry.state;
  };

  const commandOf = (service: DeploymentService): string[] =>
    service.command.map((part) => {
      if (input.python === undefined) return part;
      return part === 'python' || part === 'python3' ? input.python : part;
    });

  /**
   * The container's view, translated to this host.
   *
   * Two translations, both of them things a container runtime does and this runner
   * has to do differently: a mount target is a directory under the data root, so a
   * path the command reads (`GRAPH_PATH`) names it; and a bundle-internal address is
   * a network alias a container resolves, so on this host it becomes the loopback
   * port the process actually listens on (`http://context-service:8011`).
   */
  const loopback = (value: string): string => {
    let current = value;
    for (const alias of manifest.topology.keys()) current = current.replaceAll(`http://${alias}:`, 'http://127.0.0.1:');
    return current;
  };
  const environmentOf = (service: DeploymentService): Record<string, string> => {
    const mounts = service.volumes.map((mount) => ({ target: mount.target, host: hostPathOf(mount, dataDir) }));
    const translate = (value: string): string =>
      loopback(
        mounts.reduce((current, mount) => (current === mount.target || current.startsWith(`${mount.target}/`) ? mount.host + current.slice(mount.target.length) : current), value),
      );

    const environment: Record<string, string> = {
      PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: workDir,
      TMPDIR: workDir,
    };
    for (const [key, value] of Object.entries(service.environment)) environment[key] = translate(value);
    const overrides = service.topologyName === undefined ? undefined : input.envOverrides?.[service.topologyName];
    for (const [key, value] of Object.entries(overrides ?? {})) {
      // Overrides are deployment-run values, not manifest values: they are applied
      // last and untouched, so a typo cannot silently become a container path.
      environment[key] = value;
    }
    return environment;
  };

  const dependencyFailures = (service: DeploymentService): string[] =>
    service.dependsOn.flatMap((edge) => {
      const target = stateOf(edge.service);
      const satisfied =
        edge.condition === 'service_completed_successfully'
          ? target.status === 'exited' && target.exitCode === 0
          : edge.condition === 'service_healthy'
            ? target.status === 'ready'
            : target.status === 'running' || target.status === 'ready';
      return satisfied ? [] : [`${edge.service} (${edge.condition}) is ${target.status}`];
    });

  const answersReadiness = async (entry: Running): Promise<boolean> => {
    if (entry.readiness === undefined) return entry.state.status === 'running';
    try {
      const response = await fetch(`http://127.0.0.1:${entry.readiness.port}${entry.readiness.path}`, {
        signal: AbortSignal.timeout(2_000),
      });
      return response.status === 200;
    } catch {
      return false;
    }
  };

  const start = async (name: string): Promise<void> => {
    const service = serviceName(name);
    const definition = plan.byName.get(service);
    const entry = running.get(service);
    if (definition === undefined || entry === undefined) throw new DeploymentError(`${service} is not a service of this deployment`);
    if (entry.state.status !== 'pending') throw new DeploymentError(`${service} is already ${entry.state.status}`);
    const unsatisfied = dependencyFailures(definition);
    if (unsatisfied.length > 0) {
      throw new DeploymentError(`${service} cannot start: it waits on ${unsatisfied.join(', ')}`);
    }

    const [executable, ...args] = commandOf(definition);
    if (executable === undefined) throw new DeploymentError(`${service} declares an empty command`);
    const child = spawn(executable, args, {
      cwd: stageOf(definition),
      env: environmentOf(definition),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    entry.child = child;
    entry.state.status = 'running';
    record(service, 'started');

    child.stdout?.on('data', (chunk: Buffer) => entry.output.push(chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => entry.output.push(chunk.toString('utf8')));
    child.on('error', (error: Error) => {
      entry.output.push(`${error.message}\n`);
      entry.state.status = 'failed';
      record(service, 'failed', null);
    });
    child.on('exit', (code) => {
      entry.state.exitCode = code;
      if (entry.state.status === 'failed') return;
      entry.state.status = code === 0 ? 'exited' : 'failed';
      record(service, code === 0 ? 'exited' : 'failed', code);
    });
  };

  const wait = async (name: string): Promise<void> => {
    const service = serviceName(name);
    const entry = running.get(service);
    if (entry === undefined) throw new DeploymentError(`${service} is not a service of this deployment`);
    const deadline = Date.now() + readinessTimeoutMs;

    if (entry.state.oneShot) {
      while (entry.state.status === 'running') {
        if (Date.now() >= deadline) throw new DeploymentError(`${service} was still running after ${readinessTimeoutMs}ms\n${entry.output.join('')}`);
        await delay(probeIntervalMs);
      }
      if (entry.state.status !== 'exited' || entry.state.exitCode !== 0) {
        throw new DeploymentError(`${service} exited ${String(entry.state.exitCode)}\n${entry.output.join('')}`);
      }
      return;
    }

    while (Date.now() < deadline) {
      if (entry.state.status === 'failed') {
        throw new DeploymentError(`${service} failed to start\n${entry.output.join('')}`);
      }
      if (await answersReadiness(entry)) {
        entry.state.status = 'ready';
        record(service, 'ready');
        return;
      }
      await delay(probeIntervalMs);
    }
    throw new DeploymentError(
      `${service} did not answer http://127.0.0.1:${String(entry.readiness?.port)}${String(entry.readiness?.path)} within ${readinessTimeoutMs}ms\n${entry.output.join('')}`,
    );
  };

  const url = (topologyName: string): string => {
    const readiness = readinessProbes.get(topologyName);
    if (readiness === undefined) throw new DeploymentError(`${topologyName} declares no readiness probe in the bundle topology`);
    return `http://127.0.0.1:${readiness.port}`;
  };

  const stop = async (): Promise<void> => {
    const children = [...running.values()].flatMap((entry) => (entry.child === undefined ? [] : [entry.child]));
    for (const child of children) child.kill('SIGTERM');
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            const timer = setTimeout(() => {
              child.kill('SIGKILL');
              resolve();
            }, 10_000);
            child.on('exit', () => {
              clearTimeout(timer);
              resolve();
            });
          }),
      ),
    );
    if (input.workDir === undefined) rmSync(workDir, { recursive: true, force: true });
  };

  return {
    manifest,
    plan,
    start,
    wait,
    state: stateOf,
    output: (service: string) => running.get(serviceName(service))?.output.join('') ?? '',
    url,
    events: () => [...observed],
    stop,
  };
}

export { ManifestError };
