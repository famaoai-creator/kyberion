/**
 * Company Bootstrap — 業態別会社テンプレートの実体化
 *
 * `templates/companies/<vertical>/` に定義された業態テンプレート
 * (organization-profile / org-chart / company / identity / vision)を
 * テナントのホーム `knowledge/confidential/<slug>/`（identity はスタンス、organization-profile は
 * 組織ごとの `organizations/<slug>/`）へプレースホルダ({COMPANY_SLUG} / {COMPANY_NAME})を
 * 置換してコピーする。チームテンプレートカタログはテンプレート ID のまま
 * `knowledge/product/governance/organization-team-template-catalogs/` を
 * 参照するためコピー不要。
 *
 * Usage:
 *   pnpm onboarding company bootstrap --vertical saas-product-company --slug acme --name "ACME株式会社" [--root-dir <path>] [--force]
 */

import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
  safeWriteFile,
} from '../secure-io.js';
import { readTextFile } from '../foundation/index.js';
import {
  loadOrganizationProfileAtPath,
  ORGANIZATION_PROFILE_FILE,
  TENANT_ORGANIZATIONS_DIR,
} from './organization-profile.js';
import { isStanceEntry, stanceDirForSlug } from '../authn/stance-resolver.js';
import { tenantHomeDir } from './tenant-home.js';
import { TENANT_SLUG_PATTERN } from '../foundation/scope.js';

const SLUG_PATTERN = TENANT_SLUG_PATTERN;
const VERTICAL_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;

export interface BootstrapCompanyInput {
  vertical: string;
  slug: string;
  /** Tenant whose home receives the company files; defaults to `slug`. */
  tenantSlug?: string;
  companyName?: string;
  rootDir?: string;
  force?: boolean;
}

export interface BootstrapCompanyResult {
  /** `knowledge/confidential/{tenant}/` — the tenant home that receives the company files. */
  tenantDir: string;
  /** Stance directory that receives the stance files of the template. */
  stanceDir: string;
  writtenFiles: string[];
  catalogId: string;
}

/**
 * Where a company template entry is materialized: stance entries in the
 * stance, the organization profile in the company's own organization
 * (`{tenant home}/organizations/{org}/`, concept model v2 D3 — profiles are per
 * organization), everything else in the tenant home.
 */
export function companyTemplateEntryPath(
  entry: string,
  dirs: { tenantDir: string; stanceDir: string; organizationId: string }
): string {
  if (isStanceEntry(entry)) return path.join(dirs.stanceDir, entry);
  if (entry === ORGANIZATION_PROFILE_FILE)
    return path.join(dirs.tenantDir, TENANT_ORGANIZATIONS_DIR, dirs.organizationId, entry);
  return path.join(dirs.tenantDir, entry);
}

export function listCompanyVerticals(rootDir?: string): string[] {
  const resolvedRoot = rootDir ?? pathResolver.rootDir();
  const base = assertSafeRepositoryPath(path.join(resolvedRoot, 'templates', 'companies'), {
    allowMissingLeaf: true,
    rootDir: resolvedRoot,
  });
  if (!safeExistsSync(base)) return [];
  return (safeReaddir(base) as string[]).filter((entry) => !entry.includes('.')).sort();
}

export function bootstrapCompany(input: BootstrapCompanyInput): BootstrapCompanyResult {
  // Output goes to rootDir (isolated in tests); templates always ship with
  // the repository itself.
  const rootDir = input.rootDir ?? pathResolver.rootDir();
  const templateRoot = pathResolver.rootDir();
  const vertical = input.vertical.trim();
  const slug = input.slug.trim();
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(
      `[company-bootstrap] invalid slug '${slug}'; must match ${SLUG_PATTERN.source}`
    );
  }
  if (!VERTICAL_PATTERN.test(vertical)) {
    throw new Error(
      `[company-bootstrap] invalid vertical '${vertical}'; must match ${VERTICAL_PATTERN.source}`
    );
  }
  const templateDir = path.join(templateRoot, 'templates', 'companies', vertical);
  const safeTemplateDir = assertSafeRepositoryPath(templateDir, {
    allowMissingLeaf: true,
    rootDir: templateRoot,
  });
  if (!safeExistsSync(safeTemplateDir)) {
    const known = listCompanyVerticals(templateRoot);
    throw new Error(
      `[company-bootstrap] unknown vertical '${vertical}'. Available: ${known.join(', ') || '(none)'}`
    );
  }

  // Company files belong to the tenant (its home); files read through the stance
  // overlay (the company's operating identity) go to the stance of the same slug.
  const tenantDir = tenantHomeDir(input.tenantSlug?.trim() || slug, rootDir);
  const stanceDir = stanceDirForSlug(slug, rootDir);
  // The company's organization is keyed by its slug (the template's {COMPANY_SLUG}).
  const targetFor = (entry: string): string =>
    companyTemplateEntryPath(entry, { tenantDir, stanceDir, organizationId: slug });
  const profileTarget = assertSafeRepositoryPath(targetFor(ORGANIZATION_PROFILE_FILE), {
    allowMissingLeaf: true,
    rootDir,
  });
  // A company onboarded before D3 keeps its profile at the tenant-home root.
  const legacyProfile = assertSafeRepositoryPath(path.join(tenantDir, ORGANIZATION_PROFILE_FILE), {
    allowMissingLeaf: true,
    rootDir,
  });
  if ((safeExistsSync(profileTarget) || safeExistsSync(legacyProfile)) && !input.force) {
    throw new Error(
      `[company-bootstrap] company '${slug}' already has an organization profile. Re-run with --force to overwrite.`
    );
  }

  const companyName = input.companyName?.trim() || slug;
  safeMkdir(tenantDir, { recursive: true });
  safeMkdir(stanceDir, { recursive: true });
  const writtenFiles: string[] = [];
  for (const entry of safeReaddir(safeTemplateDir) as string[]) {
    const sourcePath = assertSafeRepositoryPath(path.join(safeTemplateDir, entry), {
      rootDir: templateRoot,
    });
    if (!safeLstat(sourcePath).isFile()) continue;
    const raw = readTextFile(sourcePath);
    // Company placeholders in JSON templates are string contents, while
    // Markdown must retain the name verbatim. Escape only the JSON content;
    // callback replacements also keep dollar replacement tokens literal.
    const templateCompanyName = entry.endsWith('.json')
      ? JSON.stringify(companyName).slice(1, -1)
      : companyName;
    const materialized = raw
      .replaceAll('{COMPANY_SLUG}', slug)
      .replaceAll('{COMPANY_NAME}', () => templateCompanyName);
    const targetPath = assertSafeRepositoryPath(targetFor(entry), {
      allowMissingLeaf: true,
      rootDir,
    });
    safeMkdir(path.dirname(targetPath), { recursive: true });
    safeWriteFile(targetPath, materialized);
    writtenFiles.push(targetPath);
  }

  // Fail fast on a broken template rather than at first mission creation.
  if (!safeLstat(profileTarget).isFile()) {
    throw new Error('[company-bootstrap] materialized organization profile must be a regular file');
  }
  const profile = loadOrganizationProfileAtPath(profileTarget);
  const catalogId = profile.team_defaults?.team_template_catalog_id ?? 'default';
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(catalogId)) {
    throw new Error(`[company-bootstrap] invalid team template catalog id '${catalogId}'`);
  }
  const catalogRel = path.join(
    'knowledge',
    'product',
    'governance',
    'organization-team-template-catalogs',
    `${catalogId}.json`
  );
  // Catalogs ship with the repository; when bootstrapping into an isolated
  // rootDir (tests), fall back to the repo's own knowledge tree.
  const catalogCandidates = [
    assertSafeRepositoryPath(path.join(rootDir, catalogRel), {
      allowMissingLeaf: true,
      rootDir,
    }),
    assertSafeRepositoryPath(path.join(pathResolver.rootDir(), catalogRel), {
      allowMissingLeaf: true,
      rootDir: pathResolver.rootDir(),
    }),
  ];
  if (
    !catalogCandidates.some(
      (candidate) => safeExistsSync(candidate) && safeLstat(candidate).isFile()
    )
  ) {
    throw new Error(
      `[company-bootstrap] team template catalog '${catalogId}' not found at ${catalogCandidates[0]}`
    );
  }

  return { tenantDir, stanceDir, writtenFiles, catalogId };
}
