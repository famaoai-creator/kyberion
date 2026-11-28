import { expect, it } from 'vitest';
import { buildAwsCostBreakdown } from './task_aws_pricing.js';

it('prices only exact flat-rate matches and keeps unsupported usage out of the subtotal', () => {
  const onDemand = {
    unit: 'Hrs',
    beginRange: '0',
    endRange: 'Inf',
    pricePerUnit: { USD: '0.123' },
  };
  const snapshot = {
    products: {
      MATCH: { attributes: { regionCode: 'ap-northeast-1' } },
      FOREIGN: { attributes: { regionCode: 'us-east-1' } },
      TIERED: { attributes: { regionCode: 'ap-northeast-1' } },
    },
    terms: {
      OnDemand: {
        MATCH: { onDemand: { priceDimensions: { flat: onDemand } } },
        FOREIGN: { onDemand: { priceDimensions: { flat: onDemand } } },
        TIERED: { onDemand: { priceDimensions: { first: { ...onDemand, endRange: '10' } } } },
      },
    },
  };
  const line = {
    workload: 'Compute',
    evidence: 'Proposal p. 2',
    monthly_quantity: '2.5',
    unit: 'Hrs',
  };
  const report = buildAwsCostBreakdown(
    {
      lines: [
        { ...line, sku: 'MATCH', model_claimed_rate: '999' },
        { ...line, sku: 'FOREIGN' },
        { ...line, sku: 'TIERED' },
        { ...line, sku: 'MATCH', unit: 'GB' },
        { ...line, sku: 'MATCH', monthly_quantity: null, unit: '' },
      ],
    },
    snapshot,
    'ap-northeast-1',
    'fixture-sha'
  );
  expect(report).toContain('USD 0.31 (1/5 lines priced)');
  expect(report).toContain('fixture-sha');
  expect(report).toContain('MATCH | Unknown | Unpriced | Unpriced');
  expect(report).not.toContain('999');
  expect(
    buildAwsCostBreakdown({ lines: [{ ...line, sku: 'MATCH' }] }, undefined, 'ap-northeast-1')
  ).toContain('(0/1 lines priced)');
});

it.each([
  ['complete', '10', false, [], 'USD 0.01 (1/1 lines priced)'],
  ['gap', '11', false, [], '(0/1 lines priced)'],
  ['overlap', '9', false, [], '(0/1 lines priced)'],
  ['ambiguous offers', '10', true, [], '(0/1 lines priced)'],
  ['conditional price', '10', false, ['OTHER'], '(0/1 lines priced)'],
] as const)('handles %s tier schedules', (_scenario, secondStart, duplicate, appliesTo, total) => {
  const offer = {
    priceDimensions: {
      second: {
        unit: 'GB',
        beginRange: secondStart,
        endRange: 'Inf',
        pricePerUnit: { USD: '0.003' },
        appliesTo,
      },
      first: {
        unit: 'GB',
        beginRange: '0',
        endRange: '10',
        pricePerUnit: { USD: '0.0004' },
      },
    },
  };
  const report = buildAwsCostBreakdown(
    {
      lines: [
        {
          workload: 'Storage',
          evidence: 'Usage inventory p. 1',
          monthly_quantity: '11',
          unit: 'GB',
          sku: 'STORAGE',
        },
      ],
    },
    {
      products: { STORAGE: { attributes: { regionCode: 'ap-northeast-1' } } },
      terms: { OnDemand: { STORAGE: duplicate ? { offer, alternative: offer } : { offer } } },
    },
    'ap-northeast-1'
  );
  expect(report).toContain(total);
});
