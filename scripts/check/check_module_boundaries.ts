import path from 'node:path';
import { getAllFiles } from '@agent/core/fs-utils';
import { readTextFile } from '@agent/core/foundation';
import { withExecutionContext } from '@agent/core/authority';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeLstat, safeWriteFile } from '@agent/core/secure-io';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';
import { resolveCiGateBaselinePath } from '../lib/ci/ci-gate-baseline.js';
import { readSafeJsonFile } from '../lib/json-input.js';

type Layer = 'foundation' | 'contracts' | 'domain' | 'orchestration';
export type CorePlacementPolicy = {
  root_modules: Record<string, { responsibility: string; reason: string }>;
  domain_roles: Record<string, string>;
};
type BoundaryConfig = {
  layers: Layer[];
  patterns: Array<{ layer: Layer; pattern: string }>;
  facade_patterns?: string[];
  direction_exceptions?: Array<{
    source: string;
    target: string;
    reason: string;
  }>;
  default_layer: Layer;
  core_placement?: CorePlacementPolicy;
};
type BoundaryBaseline = {
  version: 1;
  cycles: number;
  runtime_cycles?: number;
  max_runtime_scc_size?: number;
  direction_violations: number;
};
type DynamicImportEdge = { source: string; target: string };

const ROOT = pathResolver.rootDir();
const CONFIG_PATH = pathResolver.knowledge('product/governance/module-layer-boundaries.json');
const BASELINE_PATH = resolveCiGateBaselinePath('module-boundaries');
const SOURCE_ROOTS = ['libs', 'presence', 'satellites', 'scripts'];

/** Ownership is exhaustive: root entries need a reason; domain directories need a role. */
export function checkCoreModulePlacement(
  files: readonly string[],
  policy: CorePlacementPolicy | undefined
): string[] {
  if (!policy) return ['core placement policy is missing'];
  const errors: string[] = [];
  const roots = new Set<string>();
  const domains = new Set<string>();
  for (const file of files) {
    const relativePath = file.replaceAll('\\', '/').replace(/^libs\/core\//u, '');
    if (!/\.(?:[cm]?[jt]sx?|swift|py)$/u.test(relativePath)) continue;
    if (/\.d\.[cm]?ts$/u.test(relativePath) || /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(relativePath))
      continue;
    if (relativePath.startsWith('dist/')) continue;
    if (!relativePath.includes('/')) {
      roots.add(relativePath);
      const owner = policy.root_modules[relativePath];
      if (!owner?.responsibility?.trim() || !owner?.reason?.trim()) {
        errors.push(`unclassified core root module: ${relativePath}`);
      }
    } else {
      const domain = relativePath.split('/')[0];
      domains.add(domain);
      if (!policy.domain_roles[domain]?.trim()) errors.push(`unclassified core domain: ${domain}`);
    }
  }
  for (const name of Object.keys(policy.root_modules)) {
    if (name.includes('/') || !roots.has(name))
      errors.push(`stale core root classification: ${name}`);
  }
  for (const domain of Object.keys(policy.domain_roles)) {
    if (domain.includes('/') || !domains.has(domain))
      errors.push(`stale core domain classification: ${domain}`);
  }
  return [...new Set(errors)].sort();
}

export function readModuleBoundaryTextFile(filePath: string): string {
  if (!safeExistsSync(filePath) || !safeLstat(filePath).isFile()) {
    throw new Error(`${filePath} must be a regular file`);
  }
  return readTextFile(filePath);
}

function relative(filePath: string): string {
  return path.relative(ROOT, filePath).split(path.sep).join('/');
}

function matchesPattern(value: string, pattern: string): boolean {
  if (pattern.endsWith('/**')) return value.startsWith(pattern.slice(0, -2));
  if (!pattern.includes('*')) return value === pattern;
  const expression = new RegExp(
    `^${pattern
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]*')}$`
  );
  return expression.test(value);
}

function config(): BoundaryConfig {
  return readSafeJsonFile<BoundaryConfig>(CONFIG_PATH, 'module boundary configuration');
}

function classify(filePath: string, manifest: BoundaryConfig): Layer {
  const repoPath = relative(filePath);
  return (
    manifest.patterns.find((entry) => matchesPattern(repoPath, entry.pattern))?.layer ||
    manifest.default_layer
  );
}

function isFacade(filePath: string, manifest: BoundaryConfig): boolean {
  const repoPath = relative(filePath);
  return (manifest.facade_patterns || []).some((pattern) => matchesPattern(repoPath, pattern));
}

function directionExceptionFor(
  source: string,
  target: string,
  manifest: BoundaryConfig
): BoundaryConfig['direction_exceptions'][number] | undefined {
  return manifest.direction_exceptions?.find(
    (exception) =>
      matchesPattern(source, exception.source) && matchesPattern(target, exception.target)
  );
}

function sourceFiles(): string[] {
  return SOURCE_ROOTS.flatMap((root) => getAllFiles(pathResolver.rootResolve(root))).filter(
    (filePath) =>
      /\.[cm]?tsx?$/.test(filePath) &&
      !filePath.endsWith('.d.ts') &&
      !/(?:\.test|\.spec)\.[cm]?[jt]sx?$/.test(filePath) &&
      !filePath.includes(`${path.sep}dist${path.sep}`) &&
      !filePath.includes(`${path.sep}.next${path.sep}`)
  );
}

let coreExportTargets: Record<string, { types?: string; default?: string }> | undefined;

export function resolveModuleBoundaryImport(
  importer: string,
  specifier: string
): string | undefined {
  return resolveImport(importer, specifier, isRegularFile);
}

function isRegularFile(candidate: string): boolean {
  return safeExistsSync(candidate) && safeLstat(candidate).isFile();
}

function resolveImport(
  importer: string,
  specifier: string,
  isFile: (candidate: string) => boolean
): string | undefined {
  let base: string;
  if (specifier.startsWith('.')) base = path.resolve(path.dirname(importer), specifier);
  else if (specifier === '@agent/core') base = pathResolver.rootResolve('libs/core/index');
  else if (specifier.startsWith('@agent/core/')) {
    coreExportTargets ??= readSafeJsonFile<{
      exports: Record<string, { types?: string; default?: string }>;
    }>(pathResolver.rootResolve('libs/core/package.json'), 'core package exports').exports;
    const name = specifier.slice('@agent/core/'.length);
    const entry = coreExportTargets[`./${name}`];
    const target = entry?.types ?? entry?.default;
    const source = target?.startsWith('./dist/')
      ? target.slice('./dist/'.length).replace(/\.d\.([cm]?ts)$/u, '.$1')
      : name;
    base = pathResolver.rootResolve(`libs/core/${source}`);
  } else return undefined;

  const sourceBase = base.replace(/\.(?:[cm]?js|[cm]?ts|tsx)$/, '');
  const candidates = [
    base,
    sourceBase,
    `${sourceBase}.ts`,
    `${sourceBase}.tsx`,
    `${sourceBase}.mts`,
    path.join(sourceBase, 'index.ts'),
  ];
  return candidates.find(isFile);
}

/** Keep source offsets stable while removing comment text from import scans. */
export function maskComments(source: string): string {
  const chars = [...source];
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';
  let escaped = false;
  for (let index = 0; index < chars.length; index += 1) {
    const current = chars[index];
    const next = chars[index + 1];
    if (state === 'line') {
      if (current === '\n' || current === '\r') state = 'code';
      else chars[index] = ' ';
      continue;
    }
    if (state === 'block') {
      if (current === '*' && next === '/') {
        chars[index] = ' ';
        chars[index + 1] = ' ';
        index += 1;
        state = 'code';
      } else if (current !== '\n' && current !== '\r') {
        chars[index] = ' ';
      }
      continue;
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      if (escaped) {
        escaped = false;
      } else if (current === '\\') {
        escaped = true;
      } else if (
        (state === 'single' && current === "'") ||
        (state === 'double' && current === '"') ||
        (state === 'template' && current === '`')
      ) {
        state = 'code';
      }
      continue;
    }
    if (current === '/' && next === '/') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 1;
      state = 'line';
    } else if (current === '/' && next === '*') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 1;
      state = 'block';
    } else if (current === "'") {
      state = 'single';
    } else if (current === '"') {
      state = 'double';
    } else if (current === '`') {
      state = 'template';
    }
  }
  return chars.join('');
}

type ParsedImports = {
  runtimeStatic: string[];
  allStatic: string[];
  dynamic: string[];
};

function parseImports(filePath: string): ParsedImports {
  const text = maskComments(readModuleBoundaryTextFile(filePath));
  const runtimeStatic: string[] = [];
  const allStatic: string[] = [];
  const dynamic: string[] = [];
  const staticPattern = /(?:import|export)\s+(?:[^'";]+?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicPattern = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of text.matchAll(staticPattern)) {
    allStatic.push(match[1]);
    // Type-only imports do not create runtime module edges or initialization
    // cycles. Keep mixed `export { type X, value }` statements as runtime
    // edges, but exclude the dedicated `import type` form.
    if (/\bimport\s+type\b/u.test(match[0])) continue;
    runtimeStatic.push(match[1]);
  }
  // Test-only lazy imports exercise fixtures and optional dependencies rather
  // than production module boundaries; keep the ratchet focused on runtime
  // edges while still accounting for lazy imports in production code.
  if (!filePath.endsWith('.test.ts') && !filePath.endsWith('.test.tsx')) {
    for (const match of text.matchAll(dynamicPattern)) {
      // `typeof import('...')` is a type query, not a runtime dependency. It
      // must not manufacture a runtime cycle (or a dynamic edge) for the
      // module that owns the type.
      const prefix = text.slice(0, match.index ?? 0);
      if (/typeof\s*$/u.test(prefix.slice(-12))) continue;
      dynamic.push(match[1]);
    }
  }
  return {
    runtimeStatic: [...new Set(runtimeStatic)],
    allStatic: [...new Set(allStatic)],
    dynamic: [...new Set(dynamic)],
  };
}

function parseSourceImports(files: string[]): Map<string, ParsedImports> {
  return new Map(files.map((file) => [file, parseImports(file)]));
}

function resolveTargets(
  importer: string,
  specifiers: string[],
  resolve: typeof resolveModuleBoundaryImport
): string[] {
  return [...new Set(specifiers)]
    .map((specifier) => resolve(importer, specifier))
    .filter((target): target is string => Boolean(target));
}

function buildGraph(
  modules: Map<string, ParsedImports>,
  resolve: typeof resolveModuleBoundaryImport,
  includeDynamic = false
): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const [file, imports] of modules) {
    graph.set(
      file,
      resolveTargets(
        file,
        includeDynamic ? [...imports.runtimeStatic, ...imports.dynamic] : imports.runtimeStatic,
        resolve
      )
    );
  }
  return graph;
}

function collectDynamicImportEdges(
  modules: Map<string, ParsedImports>,
  resolve: typeof resolveModuleBoundaryImport
): DynamicImportEdge[] {
  const edges: DynamicImportEdge[] = [];
  for (const [source, imports] of modules) {
    // Compare against every static import, including type-only imports. The
    // runtime graph intentionally excludes type-only edges, but they are not
    // dynamic edges and must not be reported as such here.
    if (imports.dynamic.length === 0) continue;
    const staticTargets = new Set(resolveTargets(source, imports.allStatic, resolve));
    for (const target of resolveTargets(source, imports.dynamic, resolve)) {
      if (!staticTargets.has(target)) {
        edges.push({ source: relative(source), target: relative(target) });
      }
    }
  }
  return edges.sort((left, right) =>
    `${left.source}->${left.target}`.localeCompare(`${right.source}->${right.target}`)
  );
}

function findCycles(graph: Map<string, string[]>): string[][] {
  // Tarjan's algorithm reports strongly connected components instead of
  // depending on whichever DFS path happened to encounter a cycle first.
  // This keeps static and dynamic graphs comparable and catches multi-node
  // cycles without enumerating exponentially many simple paths.
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  const visit = (node: string): void => {
    indices.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const target of graph.get(node) || []) {
      if (!indices.has(target)) {
        visit(target);
        lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(target)!));
      } else if (onStack.has(target)) {
        lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(target)!));
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return;
    const component: string[] = [];
    let member: string | undefined;
    do {
      member = stack.pop();
      if (!member) break;
      onStack.delete(member);
      component.push(relative(member));
    } while (member !== node);

    const isSelfLoop = component.length === 1 && (graph.get(node) || []).includes(node);
    if (component.length > 1 || isSelfLoop) components.push(component.sort());
  };

  for (const file of graph.keys()) {
    if (!indices.has(file)) visit(file);
  }
  return components.sort((left, right) => left.join('|').localeCompare(right.join('|')));
}

function maxComponentSize(components: string[][]): number {
  return components.reduce((maximum, component) => Math.max(maximum, component.length), 0);
}

function findDirectionViolations(graph: Map<string, string[]>, manifest: BoundaryConfig): string[] {
  const rank = new Map(manifest.layers.map((layer, index) => [layer, index]));
  const violations: string[] = [];
  for (const [source, targets] of graph) {
    // Public API barrels intentionally compose every lower layer. Treating
    // those re-exports as implementation dependencies makes the boundary
    // checker report the facade itself as an inversion; consumers still get
    // checked at their actual implementation edges.
    if (isFacade(source, manifest)) continue;
    const sourceLayer = classify(source, manifest);
    for (const target of targets) {
      const targetLayer = classify(target, manifest);
      if (
        (rank.get(targetLayer) || 0) > (rank.get(sourceLayer) || 0) &&
        !directionExceptionFor(relative(source), relative(target), manifest)
      ) {
        violations.push(
          `${relative(source)} [${sourceLayer}] -> ${relative(target)} [${targetLayer}]`
        );
      }
    }
  }
  return violations.sort();
}

function findDirectionExceptions(
  graph: Map<string, string[]>,
  manifest: BoundaryConfig
): { active: string[]; stale: string[] } {
  const configured = manifest.direction_exceptions || [];
  const active = new Set<string>();
  const rank = new Map(manifest.layers.map((layer, index) => [layer, index]));

  for (const [source, targets] of graph) {
    const sourceRelative = relative(source);
    const sourceLayer = classify(source, manifest);
    for (const target of targets) {
      const targetRelative = relative(target);
      const targetLayer = classify(target, manifest);
      if ((rank.get(targetLayer) || 0) <= (rank.get(sourceLayer) || 0)) continue;
      const exception = directionExceptionFor(sourceRelative, targetRelative, manifest);
      if (exception) {
        active.add(`${exception.source} -> ${exception.target}`);
      }
    }
  }

  return {
    active: [...active].sort(),
    stale: configured
      .filter((exception) => !active.has(`${exception.source} -> ${exception.target}`))
      .map((exception) => `${exception.source} -> ${exception.target}: ${exception.reason}`)
      .sort(),
  };
}

export function checkModuleBoundaries(): {
  cycles: string[][];
  runtimeCycles: string[][];
  directionViolations: string[];
  directionExceptions: string[];
  staleDirectionExceptions: string[];
  dynamicImportEdges: DynamicImportEdge[];
  maxRuntimeSccSize: number;
  baseline: BoundaryBaseline;
  violations: string[];
} {
  const manifest = config();
  const files = sourceFiles();
  const modules = parseSourceImports(files);
  const fileChecks = new Map<string, boolean>();
  const resolve: typeof resolveModuleBoundaryImport = (importer, specifier) =>
    resolveImport(importer, specifier, (candidate) => {
      const cached = fileChecks.get(candidate);
      if (cached !== undefined) return cached;
      const result = isRegularFile(candidate);
      fileChecks.set(candidate, result);
      return result;
    });
  const graph = buildGraph(modules, resolve);
  // Dynamic imports are runtime dependency edges too. Excluding them lets a
  // module hide a cycle behind `await import()` while the static graph stays
  // green. Test-only fixtures remain excluded by `buildGraph`'s production
  // edge policy.
  const runtimeGraph = buildGraph(modules, resolve, true);
  const cycles = findCycles(graph);
  const runtimeCycles = findCycles(runtimeGraph);
  const maxRuntimeSccSize = maxComponentSize(runtimeCycles);
  const directionViolations = findDirectionViolations(runtimeGraph, manifest);
  const directionExceptions = findDirectionExceptions(runtimeGraph, manifest);
  const dynamicImportEdges = collectDynamicImportEdges(modules, resolve);
  const baseline = safeExistsSync(BASELINE_PATH)
    ? readSafeJsonFile<BoundaryBaseline>(BASELINE_PATH, 'module boundary baseline')
    : {
        version: 1 as const,
        cycles: cycles.length,
        runtime_cycles: runtimeCycles.length,
        max_runtime_scc_size: maxRuntimeSccSize,
        direction_violations: directionViolations.length,
      };
  const violations: string[] = [];
  const coreFiles = getAllFiles(pathResolver.rootResolve('libs/core')).map(relative);
  violations.push(...checkCoreModulePlacement(coreFiles, manifest.core_placement));
  if (cycles.length > baseline.cycles)
    violations.push(`cycles increased from ${baseline.cycles} to ${cycles.length}`);
  if (baseline.runtime_cycles !== undefined && runtimeCycles.length > baseline.runtime_cycles) {
    violations.push(
      `runtime cycles increased from ${baseline.runtime_cycles} to ${runtimeCycles.length}`
    );
  }
  if (
    baseline.max_runtime_scc_size !== undefined &&
    maxRuntimeSccSize > baseline.max_runtime_scc_size
  ) {
    violations.push(
      `max runtime SCC size increased from ${baseline.max_runtime_scc_size} to ${maxRuntimeSccSize}`
    );
  }
  if (directionViolations.length > baseline.direction_violations) {
    violations.push(
      `direction violations increased from ${baseline.direction_violations} to ${directionViolations.length}`
    );
  }
  if (directionExceptions.stale.length > 0) {
    violations.push(
      `configured direction exceptions are stale or no longer forbidden: ${directionExceptions.stale.join('; ')}`
    );
  }
  return {
    cycles,
    runtimeCycles,
    directionViolations,
    directionExceptions: directionExceptions.active,
    staleDirectionExceptions: directionExceptions.stale,
    dynamicImportEdges,
    maxRuntimeSccSize,
    baseline,
    violations,
  };
}

export const runCheckModuleBoundaries = defineScript({
  name: 'check:module-boundaries',
  flags: [],
  run(context) {
    const writeBaseline = context.argv.includes('--write-baseline');
    const report = checkModuleBoundaries();
    if (writeBaseline) {
      withExecutionContext('ecosystem_architect', () =>
        safeWriteFile(
          BASELINE_PATH,
          JSON.stringify(
            {
              version: 1,
              cycles: report.cycles.length,
              runtime_cycles: report.runtimeCycles.length,
              max_runtime_scc_size: report.maxRuntimeSccSize,
              direction_violations: report.directionViolations.length,
            },
            null,
            2
          ) + '\n'
        )
      );
      context.print(
        `[check:module-boundaries] baseline written (${report.cycles.length} cycles, ${report.directionViolations.length} direction violations, ${report.directionExceptions.length} documented exceptions, max runtime SCC ${report.maxRuntimeSccSize})`
      );
      return;
    }
    if (report.violations.length > 0) {
      throw new ScriptExitError(
        1,
        ['FAILED', ...report.violations.map((violation) => `- ${violation}`)].join('\n')
      );
    }
    context.print(
      `[check:module-boundaries] OK (${report.cycles.length} cycles, ${report.directionViolations.length} direction violations, ${report.directionExceptions.length} documented exceptions, max runtime SCC ${report.maxRuntimeSccSize}, ${report.dynamicImportEdges.length} dynamic imports tracked)`
    );
    return report;
  },
});

if (
  isDirectScript(import.meta.url, 'check_module_boundaries.ts') ||
  isDirectScript(import.meta.url, 'check_module_boundaries.js')
)
  void runCheckModuleBoundaries();
