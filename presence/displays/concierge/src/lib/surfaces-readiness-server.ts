/**
 * MSG-04 — server reader for the surfaces doctor report.
 *
 * Runs the built surfaces runtime in-process role (`surface_runtime`) and
 * projects the JSON through `projectSurfacesReadinessView`. Advisory: when the
 * bundle is missing or the child fails, returns a warn view that points at the
 * CLI instead of failing the settings page.
 */
import { pathResolver } from '@agent/core/path-resolver';
import { safeExecResultAsync, safeExistsSync } from '@agent/core/secure-io';
import { governedWorkerEnv } from './server-child-env';
import {
  projectSurfacesReadinessView,
  type SurfacesReadinessView,
} from './surfaces-readiness-view';

export const SURFACES_DOCTOR_BUNDLE = 'dist/scripts/surface/surface_runtime.bundle.js';
export const SURFACES_DOCTOR_TIMEOUT_MS = 20_000;

const FALLBACK: SurfacesReadinessView = {
  status: 'warn',
  next_steps: ['pnpm surfaces doctor --json'],
  rows: [],
};

function parseDoctorJson(stdout: string): SurfacesReadinessView | null {
  const text = stdout.trim();
  if (!text) return null;
  try {
    const body = JSON.parse(text) as Parameters<typeof projectSurfacesReadinessView>[0];
    if (!body || typeof body !== 'object') return null;
    return projectSurfacesReadinessView(body);
  } catch {
    return null;
  }
}

/** Read-only surfaces doctor projection for Concierge settings. */
export async function readSurfacesReadinessView(): Promise<SurfacesReadinessView> {
  const bundle = pathResolver.rootResolve(SURFACES_DOCTOR_BUNDLE);
  if (!safeExistsSync(bundle)) {
    return {
      ...FALLBACK,
      next_steps: ['pnpm build && pnpm surfaces doctor --json'],
    };
  }
  try {
    const result = await safeExecResultAsync(process.execPath, [bundle, 'doctor', '--json'], {
      cwd: pathResolver.rootDir(),
      env: governedWorkerEnv('surface_runtime'),
      timeoutMs: SURFACES_DOCTOR_TIMEOUT_MS,
      maxOutputMB: 2,
    });
    const projected = parseDoctorJson(result.stdout);
    if (projected) return projected;
  } catch {
    // Advisory: settings still render the CLI next step.
  }
  return FALLBACK;
}
