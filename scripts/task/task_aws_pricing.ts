import { createHash } from 'node:crypto';
import { safePublishExclusiveFileSync, safeReadFileSnapshot } from '@agent/core/secure-io';
import { parseSafeJsonObjectInput } from '../lib/json-input.js';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function field(value: unknown): string {
  return typeof value === 'string' && value.length <= 300 ? value.trim() : '';
}

function cell(value: string): string {
  return value.replace(/[\r\n|]/gu, ' ').trim();
}

function decimal(value: string): bigint | undefined {
  if (!/^\d{1,12}(?:\.\d{1,12})?$/u.test(value)) return undefined;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(12, '0'));
}

function usd(value: bigint): string {
  return `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
}

function calculateTariff(terms: Record<string, unknown>, unit: string, quantity: bigint) {
  const offers = Object.values(terms)
    .map((term) => Object.values(record(record(term).priceDimensions)).map(record))
    .filter((dimensions) => dimensions.some((dimension) => dimension.unit === unit));
  if (offers.length !== 1 || offers[0].length > 100) return undefined;

  const tiers: Array<{
    start: bigint;
    end: bigint | null;
    rate: bigint;
    amount: string;
    label: string;
  }> = [];
  for (const dimension of offers[0]) {
    const start = decimal(field(dimension.beginRange));
    const end = dimension.endRange === 'Inf' ? null : decimal(field(dimension.endRange));
    const amount = field(record(dimension.pricePerUnit).USD);
    const rate = decimal(amount);
    if (
      dimension.unit !== unit ||
      start === undefined ||
      end === undefined ||
      (end !== null && end <= start) ||
      rate === undefined ||
      (dimension.appliesTo !== undefined &&
        (!Array.isArray(dimension.appliesTo) || dimension.appliesTo.length > 0))
    )
      return undefined;
    tiers.push({
      start,
      end,
      rate,
      amount,
      label: `${dimension.beginRange}–${dimension.endRange}`,
    });
  }
  tiers.sort((left, right) => (left.start < right.start ? -1 : Number(left.start > right.start)));
  let boundary: bigint | null = 0n;
  let cost = 0n;
  for (const tier of tiers) {
    if (tier.start !== boundary) return undefined;
    boundary = tier.end;
    const upper = tier.end !== null && tier.end < quantity ? tier.end : quantity;
    if (upper > tier.start) cost += (upper - tier.start) * tier.rate;
  }
  if (boundary !== null) return undefined;
  return {
    cost: (cost + 5n * 10n ** 21n) / 10n ** 22n,
    description:
      tiers.length === 1
        ? tiers[0].amount
        : tiers.map((tier) => `${tier.label}: ${tier.amount}`).join('; '),
  };
}

export function buildAwsCostBreakdown(
  workload: Record<string, unknown>,
  snapshot: Record<string, unknown> | undefined,
  region: string,
  sourceDigest?: string
): string {
  if (!Array.isArray(workload.lines) || workload.lines.length === 0 || workload.lines.length > 100)
    throw new Error('[TASK_PRICING_INVALID] Expected 1–100 workload lines');
  const prices = record(record(snapshot?.terms).OnDemand);
  const products = record(snapshot?.products);
  let subtotal = 0n;
  let priced = 0;
  const rows = workload.lines.map((value) => {
    const line = record(value);
    const sku = field(line.sku);
    const quantity = field(line.monthly_quantity);
    const unit = field(line.unit);
    const evidence = field(line.evidence);
    const title = field(line.workload);
    const parsedQuantity = decimal(quantity);
    const unknownUsage = line.monthly_quantity === null;
    if (!title || !evidence || (!unknownUsage && (!unit || parsedQuantity === undefined)))
      throw new Error(
        '[TASK_PRICING_INVALID] Every workload line requires source evidence and either a quantity and unit or a null quantity'
      );
    const terms = Object.hasOwn(prices, sku) ? record(prices[sku]) : {};
    const product = Object.hasOwn(products, sku) ? record(products[sku]) : {};
    const tariff =
      field(record(product.attributes).regionCode) === region && parsedQuantity !== undefined
        ? calculateTariff(terms, unit, parsedQuantity)
        : undefined;
    if (tariff) {
      subtotal += tariff.cost;
      priced += 1;
    }
    return [
      title,
      evidence,
      sku || 'Unspecified',
      unknownUsage ? 'Unknown' : `${quantity} ${unit}`,
      tariff?.description ?? 'Unpriced',
      tariff ? usd(tariff.cost) : 'Unpriced',
    ]
      .map(cell)
      .join(' | ');
  });
  return [
    '# AWS On-Demand cost breakdown',
    '',
    `Region: ${cell(region)}`,
    `Snapshot SHA-256: ${sourceDigest ?? 'Not supplied'}`,
    '',
    '| Workload | Quantity evidence | SKU | Monthly usage | USD per unit | Monthly USD |',
    '| --- | --- | --- | --- | ---: | ---: |',
    ...rows.map((row) => `| ${row} |`),
    '',
    `On-Demand subtotal of matched lines: USD ${usd(subtotal)} (${priced}/${rows.length} lines priced).`,
    '',
    'Unpriced lines need an exact SKU, region and billing unit with one complete On-Demand USD rate schedule. Confirm contractual discounts, Savings Plans, support, Shield and currency assumptions separately.',
  ].join('\n');
}

export function publishAwsCostBreakdown(input: {
  workloadPath: string;
  priceListPath?: string;
  summaryPath: string;
  region: string;
}) {
  const workload = parseSafeJsonObjectInput(
    safeReadFileSnapshot(input.workloadPath, 1024 * 1024).toString('utf8'),
    'AWS workload extraction'
  );
  const raw = input.priceListPath
    ? safeReadFileSnapshot(input.priceListPath, 16 * 1024 * 1024)
    : undefined;
  const snapshot = raw
    ? parseSafeJsonObjectInput(raw.toString('utf8'), 'AWS price list')
    : undefined;
  const digest = raw ? createHash('sha256').update(raw).digest('hex') : undefined;
  safePublishExclusiveFileSync(
    input.summaryPath,
    buildAwsCostBreakdown(workload, snapshot, input.region, digest)
  );
}
