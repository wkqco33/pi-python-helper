import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { getTransport, type CommandTransport } from 'pi-helper-core';
import { runCommand } from '../core/runner.ts';
import { findVenvDir, findVenvInterpreter } from './root.ts';

export const HELPER_URL = new URL('../../helpers/scan_project.py', import.meta.url);

/** Sections the scanner can produce. A comma-separated combination is allowed. */
export type ScanMode =
  | 'environment'
  | 'manifest'
  | 'imports'
  | 'all'
  | 'environment,manifest'
  | 'environment,imports'
  | 'manifest,imports';

/** Bumped by the scanner when the request or result document changes shape. */
export const SUPPORTED_SCANNER_VERSION = 3;

export interface DeclaredDependency {
  raw: string;
  name: string;
  normalized: string;
  specifier: string;
  extras: string[];
  marker: string | null;
}

export interface ManifestSection {
  pyprojectPath: string | null;
  name: string | null;
  version: string | null;
  requiresPython: string | null;
  description: string | null;
  license: string | null;
  importName?: string;
  dependencies: DeclaredDependency[];
  optionalDependencies: Record<string, DeclaredDependency[]>;
  dependencyGroups: Record<string, DeclaredDependency[]>;
  buildBackend: string | null;
  buildRequires: string[];
  entryPoints: string[];
  toolConfiguration: Record<string, boolean>;
  /**
   * `[tool.pytest.ini_options]` as written, or null when the table is absent.
   * Left untyped because pytest accepts options this package does not model;
   * only the audited keys are read.
   */
  pytestOptions?: Record<string, unknown> | null;
  layout: 'src' | 'flat';
  modules: string[];
  legacySetupPy: boolean;
  legacySetupCfg: boolean;
  requirementsFiles: string[];
  uvWorkspaceMembers: string[];
  uvSources: string[];
  warnings: string[];
  tomlError?: string;
}

export interface LockDependencyEdge {
  name: string;
  normalized: string;
  /** Non-null when uv only includes this dependency under a platform/version condition. */
  marker: string | null;
}

export interface LockPackage {
  name: string;
  normalized: string;
  version: string | null;
  source: string | null;
  dependencies?: LockDependencyEdge[];
}

export interface LockSection {
  path: string | null;
  present: boolean;
  version: unknown;
  revision: unknown;
  requiresPython: string | null;
  packages: LockPackage[];
  warnings: string[];
}

export interface LockComparison {
  specifierCheckAvailable: boolean;
  missingFromLock: string[];
  unsatisfiedInLock: { name: string; specifier: string; locked: string }[];
  requiresPythonMismatch: { manifest: string; lock: string } | null;
  checkedCount: number;
}

export interface ImportSection {
  pythonVersion: string;
  stdlibAvailable: boolean;
  layout: 'src' | 'flat';
  localModules: string[];
  files: {
    path: string;
    imports: string[];
    /**
     * Full dotted module names the file references, so a test file can be
     * matched to the module it imports rather than only by file name.
     */
    importModules?: string[];
    typeCheckingImports: string[];
    /** `async def test_*` names in this file. */
    asyncTests?: string[];
    /** The subset of `asyncTests` that carries an async plugin marker. */
    asyncioMarkedTests?: string[];
  }[];
  thirdParty: {
    import: string;
    files: string[];
    fileCount: number;
    providers: string[];
    /** True when every importing file guards the import behind TYPE_CHECKING. */
    typeCheckingOnly: boolean;
    typeCheckingFiles: string[];
  }[];
  providersUnavailable: boolean;
  unparsable: { path: string; error: string }[];
  scannedFiles: number;
  truncated: boolean;
}

export interface EnvironmentSection {
  version: string;
  versionInfo: number[];
  executable: string;
  prefix: string;
  basePrefix: string;
  inVirtualEnvironment: boolean;
  virtualEnv: string | null;
  condaPrefix: string | null;
  candidateVenvDir: string | null;
  implementation: string;
  platform: string;
  stdlibModuleNames: boolean;
  tomlAvailable: boolean;
}

export interface ScanPayload {
  scannerVersion?: number;
  root: string;
  mode: ScanMode;
  pythonVersion: string;
  tomlAvailable: boolean;
  environment?: EnvironmentSection;
  manifest?: ManifestSection;
  lock?: LockSection;
  lockComparison?: LockComparison;
  imports?: ImportSection;
  error?: string;
}

export interface ScanOutcome {
  ok: boolean;
  interpreter?: string;
  /** Whether the interpreter came from the project environment or from PATH. */
  interpreterOrigin?: 'venv' | 'path';
  payload?: ScanPayload;
  /** Diagnostic code the caller can surface verbatim when `ok` is false. */
  code?:
    'PYTHON_NOT_FOUND' | 'SCANNER_FAILED' | 'SCANNER_INVALID_OUTPUT' | 'SCANNER_VERSION_MISMATCH';
  message?: string;
  stderr?: string;
}

const PATH_INTERPRETERS = ['python3', 'python'];
const VENV_INTERPRETERS = ['./.venv/bin/python', './.venv/bin/python3'];
const MAX_CACHED_INTERPRETERS = 64;
const CACHE_TTL_MS = 30_000;
type InterpreterCache = Map<string, { interpreter: string; expiresAt: number }>;
const localInterpreters: InterpreterCache = new Map();
const remoteInterpreters = new WeakMap<CommandTransport, InterpreterCache>();

const REMOTE_SCANNER = [
  'import sys',
  'if sys.path and sys.path[0] == "": sys.path.pop(0)',
  'import io, json',
  'frame = json.loads(sys.stdin.buffer.read())',
  'sys.stdin = io.StringIO(json.dumps(frame["request"]))',
  'name = "scan_project.py"',
  'sys.argv = [name]',
  'exec(compile(frame["source"], name, "exec"), {"__name__": "__main__", "__file__": name})',
].join('\n');

async function probeInterpreter(
  cwd: string,
  candidates: string[],
  cache: InterpreterCache,
  key: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const target = getTransport();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.interpreter;
  cache.delete(key);
  for (const interpreter of candidates) {
    if (signal?.aborted || getTransport() !== target) return undefined;
    const probe = await runCommand(interpreter, ['-c', 'import sys; print(sys.version_info[0])'], {
      cwd,
      signal,
      timeoutMs: 5000,
      maxBytes: 2048,
    });
    if (signal?.aborted || probe.cancelled || getTransport() !== target) return undefined;
    if (
      probe.code === 0 &&
      !probe.timedOut &&
      !probe.stdioHeldOpen &&
      !probe.truncated &&
      probe.stdout.trim() === '3'
    ) {
      cache.set(key, { interpreter, expiresAt: Date.now() + CACHE_TTL_MS });
      if (cache.size > MAX_CACHED_INTERPRETERS) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      return interpreter;
    }
  }
}

function cacheFor(transport: CommandTransport): InterpreterCache {
  let cache = remoteInterpreters.get(transport);
  if (!cache) {
    cache = new Map();
    remoteInterpreters.set(transport, cache);
  }
  return cache;
}

/**
 * Pick the interpreter used for read-only analysis. `python3` is preferred so a
 * `python` that points at a legacy Python 2 install is never selected.
 *
 * Successful probes are cached briefly for the working directory and execution
 * target. A cancelled or failed probe can be retried by the next caller.
 */
export async function resolveInterpreter(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const transport = getTransport();
  return transport
    ? probeInterpreter(cwd, PATH_INTERPRETERS, cacheFor(transport), `path:${cwd}`, signal)
    : probeInterpreter(
        cwd,
        PATH_INTERPRETERS,
        localInterpreters,
        `${cwd}\0${process.env.PATH ?? ''}`,
        signal,
      );
}

/**
 * Resolve the interpreter whose `site-packages` describe this project.
 *
 * The scanner answers "which distribution provides this import?" by asking the
 * interpreter it runs under. A host `python3` sees only its own site-packages,
 * so every project dependency looks unowned; the project's own interpreter sees
 * the environment that `uv sync` actually built.
 */
export async function resolveProjectInterpreter(
  root: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ interpreter?: string; origin: 'venv' | 'path' }> {
  const transport = getTransport();
  if (transport) {
    const interpreter = await probeInterpreter(
      root,
      [...VENV_INTERPRETERS, ...PATH_INTERPRETERS],
      cacheFor(transport),
      `project:${root}`,
      signal,
    );
    return { interpreter, origin: interpreter?.startsWith('./.venv/') ? 'venv' : 'path' };
  }
  const venvDir = await findVenvDir(root);
  if (venvDir) {
    const venvInterpreter = await findVenvInterpreter(venvDir);
    if (venvInterpreter) return { interpreter: venvInterpreter, origin: 'venv' };
  }
  return { interpreter: await resolveInterpreter(cwd, signal), origin: 'path' };
}

/**
 * Run the read-only scanner. A missing Python or an older interpreter without
 * `tomllib` degrades to a structured diagnostic instead of throwing, so static
 * tools remain usable in environments without Python tooling installed.
 */
export async function runScanProject(
  cwd: string,
  request: { root: string; mode: ScanMode; maxFiles?: number },
  signal?: AbortSignal,
): Promise<ScanOutcome> {
  const transport = getTransport();
  const resolved = await resolveProjectInterpreter(request.root, cwd, signal);
  const interpreter = resolved.interpreter;
  const origin = resolved.origin;
  if (!interpreter) {
    return {
      ok: false,
      code: signal?.aborted ? 'SCANNER_FAILED' : 'PYTHON_NOT_FOUND',
      message: signal?.aborted
        ? 'The project scanner was cancelled.'
        : 'No Python 3 interpreter was found in the project environment or on PATH.',
    };
  }
  const args = transport ? ['-c', REMOTE_SCANNER] : [fileURLToPath(HELPER_URL)];
  const stdin = transport
    ? JSON.stringify({
        source: await readFile(HELPER_URL, 'utf8'),
        request: { ...request, root: '.' },
      })
    : JSON.stringify(request);
  if (getTransport() !== transport) {
    return {
      ok: false,
      code: 'SCANNER_FAILED',
      message: 'The execution target changed during scanner setup.',
    };
  }
  const run = await runCommand(interpreter, args, {
    cwd: transport ? request.root : cwd,
    signal,
    timeoutMs: 30000,
    maxBytes: 2 * 1024 * 1024,
    stdin,
  });
  if (run.cancelled || run.timedOut || run.stdioHeldOpen || run.truncated) {
    return {
      ok: false,
      interpreter,
      interpreterOrigin: origin,
      code: 'SCANNER_FAILED',
      message: run.cancelled
        ? 'The project scanner was cancelled.'
        : run.truncated
          ? 'The project scanner exceeded the output limit.'
          : 'The project scanner timed out.',
    };
  }
  if (run.code !== 0) {
    return {
      ok: false,
      interpreter,
      interpreterOrigin: origin,
      code: 'SCANNER_FAILED',
      message: 'The project scanner exited with an error.',
      stderr: run.stderr.trim() || undefined,
    };
  }
  try {
    const payload = JSON.parse(run.stdout) as ScanPayload;
    if (payload.error) {
      return {
        ok: false,
        interpreter,
        interpreterOrigin: origin,
        code: 'SCANNER_FAILED',
        message: payload.error,
      };
    }
    // Refuse to interpret a document whose shape may have changed.
    if (
      typeof payload.scannerVersion === 'number' &&
      payload.scannerVersion !== SUPPORTED_SCANNER_VERSION
    ) {
      return {
        ok: false,
        interpreter,
        interpreterOrigin: origin,
        code: 'SCANNER_VERSION_MISMATCH',
        message: `The scanner reported protocol version ${payload.scannerVersion}, but this extension understands version ${SUPPORTED_SCANNER_VERSION}.`,
      };
    }
    return { ok: true, interpreter, interpreterOrigin: origin, payload };
  } catch {
    return {
      ok: false,
      interpreter,
      interpreterOrigin: origin,
      code: 'SCANNER_INVALID_OUTPUT',
      message: 'The project scanner did not return valid JSON.',
      stderr: run.stdout.slice(0, 2000),
    };
  }
}
