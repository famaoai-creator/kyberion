import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  scope: vi.fn(),
  snapshot: vi.fn(),
  submit: vi.fn(),
}));
vi.mock('@agent/core/artifact-record', () => ({ loadArtifactRecord: mocks.load }));
vi.mock('@agent/core/scope-context', () => ({ currentScope: mocks.scope }));
vi.mock('@agent/core/secure-io', () => ({ safeReadFileSnapshot: mocks.snapshot }));
vi.mock('@agent/core/path-resolver', () => ({
  pathResolver: { rootResolve: (value: string) => value },
}));
vi.mock('./scoped-completion-feedback.js', () => ({ scopedCompletionFeedback: mocks.submit }));

import { scopedArtifactFeedback } from './scoped-artifact-feedback.js';
import { resolveScopedArtifactLocator } from './scoped-artifact-locator.js';

const bytes = Buffer.from('published draft');
const revision = createHash('sha256').update(bytes).digest('hex');
const scope = { tier: 'confidential', tenant_slug: 'fixture-a', organization_id: 'org-a' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.scope.mockReturnValue(scope);
  mocks.load.mockReturnValue({
    artifact_id: 'artifact-a',
    tenant_slug: 'fixture-a',
    organization_id: 'org-a',
    storage_class: 'artifact_store',
    path: 'active/shared/artifacts/confidential/fixture-a/draft.md',
    metadata: { tier: 'confidential', content_sha256: revision },
  });
  mocks.snapshot.mockReturnValue(bytes);
  mocks.submit.mockReturnValue({});
});

it('binds a rating to the verified published revision', () => {
  expect(scopedArtifactFeedback('artifact-a', 'helpful', revision)).toMatchObject({ revision });
  expect(mocks.submit).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'artifact-a', revision, scope, outcome: 'helpful' })
  );
});

it('refuses cross-scope, stale revisions and modified artifact bytes', () => {
  mocks.scope.mockReturnValueOnce({ ...scope, organization_id: 'org-b' });
  expect(() => scopedArtifactFeedback('artifact-a')).toThrow(/UNAVAILABLE/);
  expect(mocks.snapshot).not.toHaveBeenCalled();
  expect(() => scopedArtifactFeedback('artifact-a', 'helpful', 'stale')).toThrow(/CHANGED/);
  mocks.snapshot.mockReturnValueOnce(Buffer.from('modified'));
  expect(() => scopedArtifactFeedback('artifact-a', 'helpful', revision)).toThrow(/UNAVAILABLE/);
  expect(mocks.submit).not.toHaveBeenCalled();
});

it('resolves only the active scope without reading the artifact contents', () => {
  expect(resolveScopedArtifactLocator('artifact-a')).toMatchObject({
    file: 'active/shared/artifacts/confidential/fixture-a/draft.md',
    scope,
  });
  mocks.scope.mockReturnValueOnce({ ...scope, tenant_slug: 'fixture-b' });
  expect(() => resolveScopedArtifactLocator('artifact-a')).toThrow(/UNAVAILABLE/);
  expect(mocks.snapshot).not.toHaveBeenCalled();
});
