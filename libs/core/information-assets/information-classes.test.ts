import { describe, expect, it } from 'vitest';
import productClasses from '../../../knowledge/product/orchestration/information-classes.json';
import assetTypes from '../../../knowledge/product/orchestration/information-asset-types.json';
import {
  assertInformationClassReferences,
  assertNoCredentialText,
  buildInformationClassIndex,
  buildInformationClassReport,
  findInformationClass,
  informationClassDescendants,
  informationClassLineage,
  renderInformationClassReport,
  buildInformationAssetHoldingReport,
  renderInformationAssetHoldingReport,
} from './information-classes.js';
import type {
  InformationAssetCatalog,
  InformationAssetInventoryEntry,
  InformationAssetLocation,
  InformationClassDefinition,
} from './types.js';

const product = productClasses as InformationClassDefinition[];
const scope = { tenant_slug: 'acme', organization_id: 'acme-org' };
const now = '2026-12-03T00:00:00Z';

const inventory = (
  patch: Partial<InformationAssetInventoryEntry> = {}
): InformationAssetInventoryEntry => ({
  inventory_id: 'invoice-archive',
  scope,
  title: 'Invoice archive folder',
  information_classes: ['finance.invoice'],
  container: { kind: 'storage_folder', provider: 'box', ref: '123456' },
  tier: 'confidential',
  authoritative: true,
  reviewed_at: '2026-11-01T00:00:00Z',
  review_interval_seconds: 90 * 86400,
  enabled: true,
  version: 1,
  updated_at: now,
  ...patch,
});
const location = (patch: Partial<InformationAssetLocation> = {}): InformationAssetLocation => ({
  location_id: 'invoice-mail',
  asset_type: 'customer.request',
  scope,
  binding_id: 'acme-mail',
  service_id: 'google-workspace',
  collector_id: 'gmail.history',
  selectors: { query: 'has:attachment' },
  tier: 'confidential',
  authoritative: true,
  freshness_seconds: 3600,
  enabled: true,
  version: 1,
  updated_at: now,
  ...patch,
});
const catalog = (patch: Partial<InformationAssetCatalog> = {}): InformationAssetCatalog => ({
  version: 1,
  scope,
  locations: [],
  ...patch,
});

describe('product information classes', () => {
  it('form a valid hierarchy with unique terms', () => {
    const index = buildInformationClassIndex(product);
    expect(index.size).toBe(product.length);
    expect(informationClassLineage(index, 'finance.invoice')).toEqual([
      'finance.invoice',
      'finance.accounting-record',
    ]);
  });

  it('cover every business recipe asset type', () => {
    const index = buildInformationClassIndex(product);
    for (const type of assetTypes as Array<{ asset_type: string; information_class?: string }>) {
      expect(type.information_class, type.asset_type).toBeTruthy();
      expect(index.has(type.information_class!), type.asset_type).toBe(true);
    }
  });

  it('resolves classes by id or alias, case-insensitively', () => {
    const index = buildInformationClassIndex(product);
    expect(findInformationClass(index, '請求書')?.class_id).toBe('finance.invoice');
    expect(findInformationClass(index, 'INVOICE')?.class_id).toBe('finance.invoice');
    expect(findInformationClass(index, 'no-such-class')).toBeUndefined();
  });
});

describe('tenant classes', () => {
  const narrow = {
    class_id: 'acme.vendor-invoice',
    title: 'Vendor invoice',
    aliases: ['vendor invoice'],
    broader: 'finance.invoice',
  };

  it('inherit unset fields from their broader class', () => {
    const index = buildInformationClassIndex(product, [narrow]);
    expect(index.get('acme.vendor-invoice')).toMatchObject({
      origin: 'tenant',
      default_importance: 3,
      tier_ceiling: 'confidential',
      legal_basis: expect.arrayContaining(['電子帳簿保存法']),
    });
    expect(informationClassDescendants(index, 'finance.accounting-record')).toEqual(
      new Set(['finance.accounting-record', 'finance.invoice', 'acme.vendor-invoice'])
    );
  });

  it('reject redefinition, missing broader, cycles and term collisions', () => {
    expect(() =>
      buildInformationClassIndex(product, [{ ...narrow, class_id: 'finance.invoice' }])
    ).toThrow(/redefines a product class/);
    expect(() => buildInformationClassIndex(product, [{ ...narrow, broader: 'nope' }])).toThrow(
      /not defined/
    );
    expect(() =>
      buildInformationClassIndex(product, [
        { ...narrow, class_id: 'acme.a', aliases: [], broader: 'acme.b' },
        { ...narrow, class_id: 'acme.b', aliases: [], broader: 'acme.a' },
      ])
    ).toThrow(/cycle/);
    expect(() => buildInformationClassIndex(product, [{ ...narrow, aliases: ['請求書'] }])).toThrow(
      /used by finance.invoice/
    );
  });

  it('may only tighten personal-data presence and ingest permission', () => {
    expect(() =>
      buildInformationClassIndex(product, [
        { ...narrow, broader: 'personal-data.customer', contains_personal_data: 'none' },
      ])
    ).toThrow(/cannot lower personal-data/);
    expect(() =>
      buildInformationClassIndex(product, [
        { ...narrow, broader: 'credential.secret', ingest: 'allowed' },
      ])
    ).toThrow(/cannot allow ingest/);
  });
});

describe('catalog references', () => {
  const index = buildInformationClassIndex(product);

  it('accept classified locations and inventory', () => {
    expect(() =>
      assertInformationClassReferences(
        catalog({
          locations: [location({ information_classes: ['finance.invoice'] })],
          inventory: [inventory({ location_id: 'invoice-mail' })],
        }),
        index
      )
    ).not.toThrow();
  });

  it('reject unknown classes, missing assets, dangling links and duplicate inventory', () => {
    expect(() =>
      assertInformationClassReferences(
        catalog({ inventory: [inventory({ information_classes: ['nope'] })] }),
        index
      )
    ).toThrow(/unknown information class/);
    expect(() =>
      assertInformationClassReferences(
        catalog({ inventory: [inventory({ asset_ref: { kind: 'asset', id: 'missing' } })] }),
        index
      )
    ).toThrow(/missing asset/);
    expect(() =>
      assertInformationClassReferences(
        catalog({ inventory: [inventory({ location_id: 'missing' })] }),
        index
      )
    ).toThrow(/missing location/);
    expect(() =>
      assertInformationClassReferences(catalog({ inventory: [inventory(), inventory()] }), index)
    ).toThrow(/Duplicate inventory/);
  });

  it('keep ingest-forbidden classes out of connected locations but allow inventory', () => {
    expect(() =>
      assertInformationClassReferences(
        catalog({ locations: [location({ information_classes: ['credential.secret'] })] }),
        index
      )
    ).toThrow(/ingest is forbidden/);
    expect(() =>
      assertInformationClassReferences(
        catalog({ inventory: [inventory({ information_classes: ['credential.secret'] })] }),
        index
      )
    ).not.toThrow();
  });

  it('keep links and asset references inside the caller scope', () => {
    const projectScope = { ...scope, project_id: 'project-a' };
    // A project entry cannot link an organization-level (or other project) location.
    expect(() =>
      assertInformationClassReferences(
        catalog({
          locations: [location()],
          inventory: [inventory({ scope: projectScope, location_id: 'invoice-mail' })],
        }),
        index
      )
    ).toThrow(/links missing location/);
    expect(() =>
      assertInformationClassReferences(
        catalog({
          assets: [{ asset_id: 'other-asset', kind: 'service', name: 'Other', resource_refs: [] }],
          inventory: [inventory({ asset_ref: { kind: 'asset', id: 'other-asset' } })],
        }),
        index,
        { assetIdsInScope: [] }
      )
    ).toThrow(/missing asset/);
  });

  it('validate only the focused entries for a scoped save', () => {
    const broken = catalog({
      inventory: [inventory({ inventory_id: 'other', information_classes: ['nope'] }), inventory()],
    });
    expect(() =>
      assertInformationClassReferences(broken, index, {
        focus: { inventoryIds: new Set(['invoice-archive']) },
      })
    ).not.toThrow();
    expect(() => assertInformationClassReferences(broken, index)).toThrow(/other names unknown/);
  });

  it('reject credentials in place descriptions', () => {
    for (const text of [
      'https://user:pass@example.com/share',
      'https://example.com/share?token=abc',
      'Bearer abcdefghij0123456789xyz',
      'AKIAABCDEFGHIJKLMNOP',
      'https://bucket.s3.amazonaws.com/f?X-Amz-Signature=abc',
      'AIzaSyA1234567890abcdefghijklmnopqrstuv',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'https://hooks.slack.com/services/T000/B000/XXXX',
      '-----BEGIN RSA PRIVATE KEY-----',
    ])
      expect(() => assertNoCredentialText('ref', text), text).toThrow(/credential/);
    expect(() =>
      assertNoCredentialText('ref', 'to:invoice@example.com has:attachment')
    ).not.toThrow();
    expect(() => assertNoCredentialText('ref', 'https://app.box.com/folder/123456')).not.toThrow();
    expect(() =>
      assertNoCredentialText('notes', 'bearer certificates are archived here')
    ).not.toThrow();
  });
});

describe('class report', () => {
  const index = buildInformationClassIndex(product);
  const sample = catalog({
    locations: [
      location({ information_classes: ['finance.invoice'] }),
      location({ location_id: 'unclassified' }),
    ],
    inventory: [
      inventory({ location_id: 'invoice-mail', importance: 4 }),
      inventory({
        inventory_id: 'design-root',
        title: 'Design documents',
        information_classes: ['design.spec'],
        reviewed_at: '2026-01-01T00:00:00Z',
      }),
    ],
  });

  it('answers where a class lives, how it is collected and what is overdue', () => {
    const report = buildInformationClassReport(sample, index, { now });
    expect(report.totals).toMatchObject({
      classes: 2,
      locations: 1,
      inventory: 2,
      unconnected: 1,
      review_overdue: 1,
      unclassified_locations: 1,
    });
    const invoice = report.rows.find((row) => row.class_id === 'finance.invoice')!;
    expect(invoice).toMatchObject({
      connected: 1,
      inventoried: 1,
      unconnected: 0,
      max_importance: 4,
    });
    expect(report.rows[0]!.class_id).toBe('finance.invoice');
    expect(report.rows.find((row) => row.class_id === 'design.spec')).toMatchObject({
      unconnected: 1,
      review_overdue: 1,
    });
  });

  it('filters by a class term including narrower classes', () => {
    const report = buildInformationClassReport(sample, index, { now, classTerm: '会計記録' });
    expect(report.rows.map((row) => row.class_id)).toEqual(['finance.invoice']);
    expect(report.totals).toMatchObject({ locations: 1, inventory: 1, unclassified_locations: 0 });
    expect(() => buildInformationClassReport(sample, index, { classTerm: 'nope' })).toThrow(
      /not defined/
    );
  });

  it('takes row importance from entries, not the class default', () => {
    const low = catalog({
      inventory: [inventory({ information_classes: ['design.spec'], importance: 1 })],
    });
    expect(buildInformationClassReport(low, index, { now }).rows[0]!.max_importance).toBe(1);
  });

  it('keeps reporting when a review interval cannot be represented as a date', () => {
    const source = catalog({
      inventory: [inventory({ review_interval_seconds: Number.MAX_SAFE_INTEGER })],
    });
    const report = buildInformationClassReport(source, index, { now });
    expect(report.totals.review_overdue).toBe(1);
    expect(report.rows[0]?.entries[0]?.review_due_at).toBeUndefined();
    expect(renderInformationClassReport(report)).toContain('invalid due date');
  });

  it('renders disabled records without letting metadata modify the markdown table', () => {
    const source = catalog({
      inventory: [inventory({ title: 'Finance | <internal>\nrecords', enabled: false })],
    });
    const text = renderInformationClassReport(buildInformationClassReport(source, index, { now }));
    expect(text).toContain('Finance \\| &lt;internal&gt; records');
    expect(text).toContain('| disabled |');
  });

  it('renders markdown for operators', () => {
    const text = renderInformationClassReport(buildInformationClassReport(sample, index, { now }));
    expect(text).toContain('請求書 (finance.invoice) — importance 4');
    expect(text).toContain('⚠️');
    expect(text).toContain('Unclassified connected locations: unclassified');
  });
});

describe('asset holding report', () => {
  const index = buildInformationClassIndex(product);
  const sample = catalog({
    assets: [
      { asset_id: 'wiki', kind: 'service', name: 'Team wiki', resource_refs: [] },
      { asset_id: 'storage', kind: 'service', name: 'File storage', resource_refs: [] },
    ],
    locations: [
      location({
        information_classes: ['finance.invoice'],
        asset_ref: { kind: 'organization_service', id: 'mail' },
      }),
    ],
    inventory: [
      inventory({
        inventory_id: 'specs',
        information_classes: ['design.spec'],
        asset_ref: { kind: 'asset', id: 'wiki' },
      }),
      inventory({
        inventory_id: 'hr',
        information_classes: ['personal-data.employee'],
        asset_ref: { kind: 'asset', id: 'wiki' },
        reviewed_at: '2026-01-01T00:00:00Z',
      }),
      inventory({ inventory_id: 'loose', information_classes: ['meeting.minutes'] }),
    ],
  });

  it('rolls classes, importance and personal data up to each owning asset', () => {
    const report = buildInformationAssetHoldingReport(sample, index, { now });
    expect(report.rows.map((row) => row.key)).toEqual([
      'asset:wiki',
      'organization_service:mail',
      'asset:storage',
      'unowned',
    ]);
    expect(report.rows[0]).toMatchObject({
      name: 'Team wiki',
      max_importance: 4,
      contains_personal_data: 'always',
      places: 2,
      inventoried: 2,
      review_overdue: 1,
    });
    expect(report.rows[0]!.classes.map((item) => item.class_id)).toEqual([
      'personal-data.employee',
      'design.spec',
    ]);
    // A registered asset with no place still shows, so gaps are visible.
    expect(report.rows[2]).toMatchObject({ places: 0, max_importance: null });
  });

  it('filters by asset id and renders markdown', () => {
    const report = buildInformationAssetHoldingReport(sample, index, { now, assetId: 'mail' });
    expect(report.rows.map((row) => row.key)).toEqual(['organization_service:mail']);
    expect(() => buildInformationAssetHoldingReport(sample, index, { assetId: 'nope' })).toThrow(
      /holds no registered place/
    );
    const text = renderInformationAssetHoldingReport(
      buildInformationAssetHoldingReport(sample, index, { now })
    );
    expect(text).toContain('Team wiki (asset:wiki) — importance 4');
    expect(text).toContain('| personal-data.employee |');
  });
});
