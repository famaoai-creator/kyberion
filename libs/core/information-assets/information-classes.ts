/**
 * Information Class: what a piece of information is, and how important it is.
 *
 * Product base classes live in a governed data file so operators can evolve
 * them without code changes; tenants narrow them in their organization
 * catalog (`classes[]`) with a `broader` link. Importance feeds risk
 * judgement and prioritization only — authorization stays with tier, scope
 * and the permission layer.
 */
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { fail } from '../surface/surface-management-contract.js';
import { assertAllowedHostedTool } from './hosted-tool-policy.js';
import type {
  InformationAssetCatalog,
  InformationAssetRef,
  InformationAssetInventoryEntry,
  InformationClassDefinition,
  ManagedInformationAsset,
  InformationImportance,
  PersonalDataPresence,
  TenantInformationClass,
} from './types.js';

export interface EffectiveInformationClass extends InformationClassDefinition {
  origin: 'product' | 'tenant';
}
export type InformationClassIndex = ReadonlyMap<string, EffectiveInformationClass>;

const PERSONAL_DATA_RANK: Record<PersonalDataPresence, number> = {
  none: 0,
  possible: 1,
  always: 2,
};

export function loadProductInformationClasses(): InformationClassDefinition[] {
  return defineCatalog<InformationClassDefinition[]>({
    id: 'information-classes',
    path: path.join(
      pathResolver.rootDir(),
      'knowledge/product/orchestration/information-classes.json'
    ),
    schema: path.join(
      pathResolver.rootDir(),
      'knowledge/product/schemas/information-classes.schema.json'
    ),
  }).load();
}

const normalizeTerm = (term: string) => term.trim().toLowerCase();

/**
 * Merge product and tenant classes into one index. Tenant classes inherit the
 * unset fields of their broader class and may only tighten personal-data
 * presence and ingest permission.
 */
export function buildInformationClassIndex(
  product: readonly InformationClassDefinition[],
  tenant: readonly TenantInformationClass[] = []
): InformationClassIndex {
  const declared = new Map<
    string,
    { origin: 'product' | 'tenant'; value: InformationClassDefinition | TenantInformationClass }
  >();
  for (const value of product) {
    if (declared.has(value.class_id))
      fail('invalid_catalog', 409, `Duplicate information class ${value.class_id}.`);
    declared.set(value.class_id, { origin: 'product', value });
  }
  for (const value of tenant) {
    const prior = declared.get(value.class_id);
    if (prior)
      fail(
        'invalid_catalog',
        409,
        prior.origin === 'product'
          ? `Tenant class ${value.class_id} redefines a product class; narrow it with a new class_id and broader.`
          : `Duplicate tenant information class ${value.class_id}.`
      );
    declared.set(value.class_id, { origin: 'tenant', value });
  }
  const resolved = new Map<string, EffectiveInformationClass>();
  const resolve = (classId: string, visiting: Set<string>): EffectiveInformationClass => {
    const done = resolved.get(classId);
    if (done) return done;
    const entry = declared.get(classId);
    if (!entry) fail('invalid_catalog', 409, `Information class ${classId} is not defined.`);
    if (visiting.has(classId))
      fail('invalid_catalog', 409, `Information class cycle at ${classId}.`);
    visiting.add(classId);
    const parent = entry.value.broader ? resolve(entry.value.broader, visiting) : undefined;
    let effective: EffectiveInformationClass;
    if (entry.origin === 'product') {
      effective = { ...(entry.value as InformationClassDefinition), origin: 'product' };
    } else {
      const own = entry.value as TenantInformationClass;
      const base = parent!;
      const containsPersonalData = own.contains_personal_data ?? base.contains_personal_data;
      if (
        PERSONAL_DATA_RANK[containsPersonalData] < PERSONAL_DATA_RANK[base.contains_personal_data]
      )
        fail(
          'invalid_catalog',
          409,
          `Tenant class ${own.class_id} cannot lower personal-data presence of ${base.class_id}.`
        );
      const ingest = own.ingest ?? base.ingest;
      if (base.ingest === 'forbidden' && ingest !== 'forbidden')
        fail(
          'invalid_catalog',
          409,
          `Tenant class ${own.class_id} cannot allow ingest forbidden by ${base.class_id}.`
        );
      effective = {
        class_id: own.class_id,
        title: own.title,
        description: own.description ?? base.description,
        aliases: own.aliases,
        broader: own.broader,
        default_importance: own.default_importance ?? base.default_importance,
        tier_ceiling: base.tier_ceiling,
        contains_personal_data: containsPersonalData,
        ingest,
        ...(base.retention_hint ? { retention_hint: base.retention_hint } : {}),
        ...(base.legal_basis ? { legal_basis: base.legal_basis } : {}),
        origin: 'tenant',
      };
    }
    visiting.delete(classId);
    resolved.set(classId, effective);
    return effective;
  };
  for (const classId of declared.keys()) resolve(classId, new Set());
  const terms = new Map<string, string>();
  for (const value of resolved.values()) {
    for (const term of [value.class_id, ...value.aliases].map(normalizeTerm)) {
      const owner = terms.get(term);
      if (owner && owner !== value.class_id)
        fail(
          'invalid_catalog',
          409,
          `Information class term "${term}" is used by ${owner} and ${value.class_id}.`
        );
      terms.set(term, value.class_id);
    }
  }
  return resolved;
}

/** Find a class by id or alias (case-insensitive). */
export function findInformationClass(
  index: InformationClassIndex,
  term: string
): EffectiveInformationClass | undefined {
  const wanted = normalizeTerm(term);
  for (const value of index.values())
    if ([value.class_id, ...value.aliases].some((candidate) => normalizeTerm(candidate) === wanted))
      return value;
  return undefined;
}

/** The class and its broader chain, nearest first. */
export function informationClassLineage(index: InformationClassIndex, classId: string): string[] {
  const lineage: string[] = [];
  let current = index.get(classId);
  while (current) {
    lineage.push(current.class_id);
    current = current.broader ? index.get(current.broader) : undefined;
  }
  return lineage;
}

/** The class and every narrower class. */
export function informationClassDescendants(
  index: InformationClassIndex,
  classId: string
): Set<string> {
  const children = new Map<string, string[]>();
  for (const value of index.values()) {
    if (!value.broader) continue;
    const siblings = children.get(value.broader);
    if (siblings) siblings.push(value.class_id);
    else children.set(value.broader, [value.class_id]);
  }
  const result = new Set<string>();
  if (!index.has(classId)) return result;
  const pending = [classId];
  while (pending.length) {
    const current = pending.pop()!;
    if (result.has(current)) continue;
    result.add(current);
    for (const child of children.get(current) ?? []) pending.push(child);
  }
  return result;
}

const SECRET_SHAPES: readonly RegExp[] = [
  /:\/\/[^/\s:@]+:[^/\s@]+@/u, // credentials in URL userinfo
  /[?&](?:access_)?(?:token|key|secret|password|passwd|sig|signature|api[_-]?key)=/iu,
  /[?&](?:client_secret|x-amz-signature|x-goog-signature|x-amz-credential)=/iu,
  /\bbearer\s+(?=[a-z0-9._~+/-]*\d)[a-z0-9._~+/-]{12,}/iu,
  /\bAIza[0-9A-Za-z_-]{30,}/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u, // JWT
  /hooks\.slack\.com\/services\//iu,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/u,
  /\bsk-[A-Za-z0-9_-]{20,}/u,
  /\bxox[abpors]-[A-Za-z0-9-]{10,}/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
];

/** Reject text that carries a credential. Containers name places, never secrets. */
export function assertNoCredentialText(field: string, text: string | undefined): void {
  if (!text) return;
  // Shape-based on purpose: the active-secret registry would pull tier-guard into every catalog read.
  if (SECRET_SHAPES.some((shape) => shape.test(text)))
    fail(
      'invalid_location',
      400,
      `${field} looks like it contains a credential — store secrets in a service binding and name only the place here.`
    );
}

export function assertInventoryEntryText(entry: InformationAssetInventoryEntry): void {
  assertNoCredentialText('inventory.title', entry.title);
  assertNoCredentialText('inventory.container.ref', entry.container.ref);
  assertNoCredentialText('inventory.container.provider', entry.container.provider);
  assertNoCredentialText('inventory.notes', entry.notes);
  if (entry.access) {
    try {
      assertAllowedHostedTool(entry.access.tool);
    } catch {
      fail(
        'invalid_inventory',
        400,
        `Inventory ${entry.inventory_id} access tool ${entry.access.tool} is not an allowed read-only hosted tool (hosted-tool-policy.json).`
      );
    }
    const walk = (value: unknown, field: string): void => {
      if (typeof value === 'string') assertNoCredentialText(field, value);
      else if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${field}[${i}]`));
      else if (value && typeof value === 'object')
        for (const [key, item] of Object.entries(value)) walk(item, `${field}.${key}`);
    };
    walk(entry.access.args, 'inventory.access.args');
  }
}

/**
 * Cross-reference checks the JSON schema cannot express: every class is
 * defined, asset references resolve, inventory links name a location, and no
 * connected location collects a class whose ingest is forbidden.
 */
export interface InformationClassReferenceOptions {
  /** Validate only these entries (a scoped save must not fail on, or name, other scopes' data). */
  focus?: { locationIds?: ReadonlySet<string>; inventoryIds?: ReadonlySet<string> };
  /** Asset IDs the caller may reference; defaults to every catalog asset. */
  assetIdsInScope?: readonly string[];
}
export function assertInformationClassReferences(
  catalog: InformationAssetCatalog,
  index: InformationClassIndex,
  options: InformationClassReferenceOptions = {}
): void {
  const assets = new Set(
    options.assetIdsInScope ?? (catalog.assets ?? []).map((asset) => asset.asset_id)
  );
  const locations = new Map(catalog.locations.map((loc) => [loc.location_id, loc]));
  const focus = options.focus;
  const checkClasses = (
    owner: string,
    classIds: readonly string[] | undefined,
    connected: boolean
  ) => {
    for (const classId of classIds ?? []) {
      const value = index.get(classId);
      if (!value)
        fail('invalid_location', 400, `${owner} names unknown information class ${classId}.`);
      if (connected && value.ingest === 'forbidden')
        fail(
          'invalid_location',
          400,
          `${owner} collects ${classId}, whose ingest is forbidden — register it as inventory instead.`
        );
    }
  };
  const checkAsset = (owner: string, ref: { kind: string; id: string } | undefined) => {
    if (ref?.kind === 'asset' && !assets.has(ref.id))
      fail('invalid_location', 400, `${owner} references missing asset ${ref.id}.`);
  };
  for (const loc of catalog.locations) {
    if (focus && !focus.locationIds?.has(loc.location_id)) continue;
    checkClasses(`Location ${loc.location_id}`, loc.information_classes, true);
    checkAsset(`Location ${loc.location_id}`, loc.asset_ref);
  }
  const seen = new Set<string>();
  for (const entry of catalog.inventory ?? []) {
    const owner = `Inventory ${entry.inventory_id}`;
    if (seen.has(entry.inventory_id))
      fail('invalid_catalog', 409, `Duplicate inventory entry ${entry.inventory_id}.`);
    seen.add(entry.inventory_id);
    if (focus && !focus.inventoryIds?.has(entry.inventory_id)) continue;
    checkClasses(owner, entry.information_classes, false);
    checkAsset(owner, entry.asset_ref);
    // A link must stay inside the entry's own scope; other scopes read as missing.
    const linked = entry.location_id ? locations.get(entry.location_id) : undefined;
    if (
      entry.location_id &&
      (!linked || (linked.scope.project_id ?? undefined) !== (entry.scope.project_id ?? undefined))
    )
      fail('invalid_location', 400, `${owner} links missing location ${entry.location_id}.`);
  }
}

export interface InformationClassReportEntry {
  kind: 'location' | 'inventory';
  id: string;
  title: string;
  importance: InformationImportance;
  enabled: boolean;
  container?: string;
  collector_id?: string;
  linked_location_id?: string;
  review_due_at?: string;
  review_overdue?: boolean;
}
export interface InformationClassReportRow {
  class_id: string;
  title: string;
  origin: 'product' | 'tenant';
  lineage: string[];
  max_importance: InformationImportance;
  contains_personal_data: PersonalDataPresence;
  connected: number;
  inventoried: number;
  unconnected: number;
  review_overdue: number;
  entries: InformationClassReportEntry[];
}
export interface InformationClassReport {
  scope: InformationAssetCatalog['scope'];
  generated_at: string;
  class_filter?: string;
  totals: {
    classes: number;
    locations: number;
    inventory: number;
    unconnected: number;
    review_overdue: number;
    unclassified_locations: number;
  };
  rows: InformationClassReportRow[];
  unclassified_locations: string[];
}

/** Per-class view of where information lives and how well it is covered. */
export function buildInformationClassReport(
  catalog: InformationAssetCatalog,
  index: InformationClassIndex,
  options: { now?: string; classTerm?: string; includeEmpty?: boolean } = {}
): InformationClassReport {
  const now = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  let filter: Set<string> | undefined;
  if (options.classTerm) {
    const match = findInformationClass(index, options.classTerm);
    if (!match) fail('not_found', 404, `Information class "${options.classTerm}" is not defined.`);
    filter = informationClassDescendants(index, match.class_id);
  }
  const rows = new Map<string, InformationClassReportRow>();
  const rowFor = (classId: string) => {
    let row = rows.get(classId);
    if (!row) {
      const value = index.get(classId);
      if (!value)
        fail('invalid_catalog', 409, `Catalog references undefined information class ${classId}.`);
      row = {
        class_id: classId,
        title: value.title,
        origin: value.origin,
        lineage: informationClassLineage(index, classId),
        max_importance: 1,
        contains_personal_data: value.contains_personal_data,
        connected: 0,
        inventoried: 0,
        unconnected: 0,
        review_overdue: 0,
        entries: [],
      };
      rows.set(classId, row);
    }
    return row;
  };
  const importanceOf = (classId: string, explicit?: InformationImportance) =>
    (explicit ?? index.get(classId)?.default_importance ?? 1) as InformationImportance;
  const unclassified: string[] = [];
  let overdueTotal = 0;
  let unconnectedTotal = 0;
  for (const loc of catalog.locations) {
    if (!loc.information_classes?.length) {
      if (!filter) unclassified.push(loc.location_id);
      continue;
    }
    for (const classId of loc.information_classes) {
      if (filter && !filter.has(classId)) continue;
      const row = rowFor(classId);
      const importance = importanceOf(classId, loc.importance);
      row.max_importance = Math.max(row.max_importance, importance) as InformationImportance;
      row.connected += 1;
      row.entries.push({
        kind: 'location',
        id: loc.location_id,
        title: loc.location_id,
        importance,
        enabled: loc.enabled,
        collector_id: loc.collector_id,
      });
    }
  }
  for (const entry of catalog.inventory ?? []) {
    const due = new Date(Date.parse(entry.reviewed_at) + entry.review_interval_seconds * 1000);
    const dueMs = due.getTime();
    const validDue = Number.isFinite(dueMs);
    const overdue = !validDue || !Number.isFinite(nowMs) || dueMs < nowMs;
    let counted = false;
    for (const classId of entry.information_classes) {
      if (filter && !filter.has(classId)) continue;
      const row = rowFor(classId);
      const importance = importanceOf(classId, entry.importance);
      row.max_importance = Math.max(row.max_importance, importance) as InformationImportance;
      row.inventoried += 1;
      if (!entry.location_id) row.unconnected += 1;
      if (overdue) row.review_overdue += 1;
      row.entries.push({
        kind: 'inventory',
        id: entry.inventory_id,
        title: entry.title,
        importance,
        enabled: entry.enabled,
        container: `${entry.container.kind}${entry.container.provider ? `:${entry.container.provider}` : ''}`,
        ...(entry.location_id ? { linked_location_id: entry.location_id } : {}),
        ...(validDue ? { review_due_at: due.toISOString() } : {}),
        review_overdue: overdue,
      });
      counted = true;
    }
    if (counted && overdue) overdueTotal += 1;
    if (counted && !entry.location_id) unconnectedTotal += 1;
  }
  if (options.includeEmpty) for (const classId of filter ?? index.keys()) rowFor(classId);
  // Importance comes from the entries; an empty row shows the class default.
  for (const row of rows.values())
    if (!row.entries.length) row.max_importance = index.get(row.class_id)!.default_importance;
  const shownLocations = new Set<string>();
  const shownInventory = new Set<string>();
  for (const row of rows.values())
    for (const entry of row.entries)
      (entry.kind === 'location' ? shownLocations : shownInventory).add(entry.id);
  const ordered = [...rows.values()].sort(
    (a, b) => b.max_importance - a.max_importance || a.class_id.localeCompare(b.class_id)
  );
  return {
    scope: catalog.scope,
    generated_at: now,
    ...(options.classTerm ? { class_filter: options.classTerm } : {}),
    totals: {
      classes: ordered.filter((row) => row.entries.length).length,
      locations: shownLocations.size,
      inventory: shownInventory.size,
      unconnected: unconnectedTotal,
      review_overdue: overdueTotal,
      unclassified_locations: unclassified.length,
    },
    rows: ordered,
    unclassified_locations: unclassified,
  };
}

/** Text safe to place in an operator markdown report (line, cell or heading). */
export function reportText(value: string): string {
  return value
    .replace(/[\r\n]+/gu, ' ')
    .replace(/[&<>]/gu, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]!)
    .replace(/[\\|`*_[\]]/gu, '\\$&');
}

/** Markdown rendering for operators. */
export function renderInformationClassReport(report: InformationClassReport): string {
  const lines = [
    `# Information classes — ${report.scope.tenant_slug} / ${report.scope.organization_id}`,
    '',
    `- generated: ${report.generated_at}${report.class_filter ? ` / class filter: ${reportText(report.class_filter)}` : ''}`,
    `- classes ${report.totals.classes} / connected locations ${report.totals.locations} / inventory ${report.totals.inventory} (unconnected ${report.totals.unconnected}, review overdue ${report.totals.review_overdue})`,
    '',
  ];
  if (!report.rows.length)
    lines.push('No classified location or inventory entry is registered.', '');
  for (const row of report.rows) {
    lines.push(
      `## ${reportText(row.title)} (${row.class_id}) — importance ${row.max_importance}`,
      '',
      `connected ${row.connected} / inventory ${row.inventoried} (unconnected ${row.unconnected}, review overdue ${row.review_overdue}) / personal data: ${row.contains_personal_data}`,
      ''
    );
    if (row.entries.length) {
      lines.push(
        '| kind | id | title | container / collector | status | importance | review due |',
        '| --- | --- | --- | --- | --- | --- | --- |'
      );
      for (const entry of row.entries)
        lines.push(
          `| ${entry.kind === 'location' ? 'connected' : 'inventory'} | ${entry.id} | ${reportText(entry.title)} | ${reportText(
            entry.kind === 'location'
              ? entry.collector_id
              : `${entry.container}${entry.linked_location_id ? ` → ${entry.linked_location_id}` : ''}`
          )} | ${entry.enabled ? 'enabled' : 'disabled'} | ${entry.importance} | ${entry.review_due_at ? `${entry.review_due_at.slice(0, 10)}${entry.review_overdue ? ' ⚠️' : ''}` : entry.review_overdue ? 'invalid due date ⚠️' : '—'} |`
        );
      lines.push('');
    }
  }
  if (report.unclassified_locations.length)
    lines.push(`Unclassified connected locations: ${report.unclassified_locations.join(', ')}`, '');
  return lines.join('\n');
}

export interface InformationAssetHoldingRow {
  /** `asset:<id>`, `organization_service:<id>`, or `unowned` for places without asset_ref. */
  key: string;
  ref?: InformationAssetRef;
  name: string;
  asset_kind?: ManagedInformationAsset['kind'];
  max_importance: InformationImportance | null;
  contains_personal_data: PersonalDataPresence | null;
  ingest_forbidden: boolean;
  places: number;
  connected: number;
  inventoried: number;
  unconnected: number;
  review_overdue: number;
  classes: Array<{
    class_id: string;
    title: string;
    places: number;
    max_importance: InformationImportance;
  }>;
}

export interface InformationAssetHoldingReport {
  scope: InformationAssetCatalog['scope'];
  generated_at: string;
  asset_filter?: string;
  rows: InformationAssetHoldingRow[];
}

/**
 * Per-Asset view: which information classes each Asset (or organization service)
 * holds through its connected locations and inventoried places, with the highest
 * importance and personal-data presence. Risk input only, never authorization.
 */
export function buildInformationAssetHoldingReport(
  catalog: InformationAssetCatalog,
  index: InformationClassIndex,
  options: { now?: string; assetId?: string } = {}
): InformationAssetHoldingReport {
  const now = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const names = new Map((catalog.assets ?? []).map((asset) => [asset.asset_id, asset]));
  const rows = new Map<
    string,
    InformationAssetHoldingRow & { classMap: Map<string, { places: number; max: number }> }
  >();
  const rowFor = (ref?: InformationAssetRef) => {
    const key = ref ? `${ref.kind}:${ref.id}` : 'unowned';
    let row = rows.get(key);
    if (!row) {
      const asset = ref?.kind === 'asset' ? names.get(ref.id) : undefined;
      row = {
        key,
        ...(ref ? { ref } : {}),
        name: asset?.name ?? ref?.id ?? '(no owning asset)',
        ...(asset ? { asset_kind: asset.kind } : {}),
        max_importance: null,
        contains_personal_data: null,
        ingest_forbidden: false,
        places: 0,
        connected: 0,
        inventoried: 0,
        unconnected: 0,
        review_overdue: 0,
        classes: [],
        classMap: new Map(),
      };
      rows.set(key, row);
    }
    return row;
  };
  for (const asset of catalog.assets ?? []) rowFor({ kind: 'asset', id: asset.asset_id });
  const addClasses = (
    row: ReturnType<typeof rowFor>,
    classIds: readonly string[],
    explicit?: InformationImportance
  ) => {
    for (const classId of classIds) {
      const value = index.get(classId);
      if (!value) continue;
      const importance = explicit ?? value.default_importance;
      row.max_importance = Math.max(row.max_importance ?? 1, importance) as InformationImportance;
      if (
        !row.contains_personal_data ||
        PERSONAL_DATA_RANK[value.contains_personal_data] >
          PERSONAL_DATA_RANK[row.contains_personal_data]
      )
        row.contains_personal_data = value.contains_personal_data;
      if (value.ingest === 'forbidden') row.ingest_forbidden = true;
      const item = row.classMap.get(classId) ?? { places: 0, max: 1 };
      item.places += 1;
      item.max = Math.max(item.max, importance);
      row.classMap.set(classId, item);
    }
  };
  for (const loc of catalog.locations) {
    const row = rowFor(loc.asset_ref);
    row.places += 1;
    row.connected += 1;
    addClasses(row, loc.information_classes ?? [], loc.importance);
  }
  for (const entry of catalog.inventory ?? []) {
    const row = rowFor(entry.asset_ref);
    const due = Date.parse(entry.reviewed_at) + entry.review_interval_seconds * 1000;
    row.places += 1;
    row.inventoried += 1;
    if (!entry.location_id) row.unconnected += 1;
    if (!(Number.isFinite(due) && Number.isFinite(nowMs)) || due < nowMs) row.review_overdue += 1;
    addClasses(row, entry.information_classes, entry.importance);
  }
  let selected = [...rows.values()];
  if (options.assetId) {
    selected = selected.filter(
      (row) => row.ref?.id === options.assetId || row.key === options.assetId
    );
    if (!selected.length)
      fail('not_found', 404, `Asset "${options.assetId}" holds no registered place.`);
  }
  const ordered = selected
    .map(({ classMap, ...row }) => ({
      ...row,
      classes: [...classMap.entries()]
        .map(([class_id, item]) => ({
          class_id,
          title: index.get(class_id)!.title,
          places: item.places,
          max_importance: item.max as InformationImportance,
        }))
        .sort(
          (a, b) =>
            b.max_importance - a.max_importance ||
            b.places - a.places ||
            a.class_id.localeCompare(b.class_id)
        ),
    }))
    .sort(
      (a, b) =>
        Number(a.key === 'unowned') - Number(b.key === 'unowned') ||
        (b.max_importance ?? 0) - (a.max_importance ?? 0) ||
        a.key.localeCompare(b.key)
    );
  return {
    scope: catalog.scope,
    generated_at: now,
    ...(options.assetId ? { asset_filter: options.assetId } : {}),
    rows: ordered,
  };
}

/** Markdown rendering of the per-Asset view. */
export function renderInformationAssetHoldingReport(report: InformationAssetHoldingReport): string {
  const lines = [
    `# Information held by asset — ${report.scope.tenant_slug} / ${report.scope.organization_id}`,
    '',
    `- generated: ${report.generated_at}${report.asset_filter ? ` / asset filter: ${reportText(report.asset_filter)}` : ''}`,
    '',
  ];
  if (!report.rows.length) lines.push('No asset or place is registered.', '');
  for (const row of report.rows) {
    lines.push(
      `## ${reportText(row.name)} (${row.key}) — importance ${row.max_importance ?? '—'}`,
      '',
      `places ${row.places} (connected ${row.connected} / inventory ${row.inventoried}, unconnected ${row.unconnected}, review overdue ${row.review_overdue}) / personal data: ${row.contains_personal_data ?? '—'}${row.ingest_forbidden ? ' / holds ingest-forbidden class' : ''}`,
      ''
    );
    if (row.classes.length) {
      lines.push('| class | title | places | importance |', '| --- | --- | --- | --- |');
      for (const item of row.classes)
        lines.push(
          `| ${item.class_id} | ${reportText(item.title)} | ${item.places} | ${item.max_importance} |`
        );
      lines.push('');
    }
  }
  return lines.join('\n');
}
