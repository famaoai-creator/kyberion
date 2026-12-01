import * as path from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { safeReadFile } from '@agent/core/secure-io';
import { describeStoreGrantBoundary, productSourceFiles } from './helpers/store-grant-boundary.js';

const compatibilityCallers = new Set([
  'libs/core/actuator/actuator-sdk.ts',
  'libs/core/dot/dot-wake-backend.ts',
  'libs/core/pipeline/adf-engine.ts',
  'libs/core/plugin/plugin-grant-runtime.ts',
  'libs/core/shell/sandbox-policy.ts',
  'scripts/dot/dot_executor_step.ts',
]);

const promotionWriters = new Set([
  'libs/core/workforce/artifact-store.ts',
  'libs/core/workforce/scratch-promotion.ts',
]);

it('keeps legacy sandbox policy use within its compatibility callers', () => {
  const violations: string[] = [];
  for (const file of productSourceFiles()) {
    const relative = path.relative(process.cwd(), file).split(path.sep).join('/');
    const source = String(safeReadFile(file, { encoding: 'utf8' }));
    if (!/withSandboxPolicy|withPromotedScratchFile/.test(source)) continue;
    const visit = (node: ts.Node): void => {
      if (
        (ts.isIdentifier(node) || ts.isStringLiteral(node)) &&
        ((node.text === 'withSandboxPolicy' && !compatibilityCallers.has(relative)) ||
          (node.text === 'withPromotedScratchFile' && !promotionWriters.has(relative)))
      ) {
        violations.push(relative);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  }
  expect([...new Set(violations)]).toEqual([]);
});

describeStoreGrantBoundary('Sandbox execution context trusted import boundary', {
  implementation: 'libs/core/foundation/execution-authority-context.ts',
  issuers: new Map(),
  consumers: new Map(
    [
      'libs/core/organization/tenant-rate-limiter.ts',
      'libs/core/governance/audit-chain.ts',
      'libs/core/scope-envelope.ts',
      'libs/core/shell/sandbox-policy.ts',
      'libs/core/workforce/artifact-store.ts',
      'libs/core/workforce/delegated-task-observability.ts',
      'libs/core/workforce/scratch-promotion.ts',
    ].map((file) => [file, ['executionAuthorityContext']])
  ),
});
