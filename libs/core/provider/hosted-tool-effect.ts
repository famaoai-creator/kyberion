/** Read / write classification of hosted tool names by verb patterns (pure). */
export type HostedToolEffect = 'read' | 'write' | 'unknown';

export interface HostedToolEffectPatterns {
  read: string[];
  write: string[];
}

/** Write wins over read (camelCase is read as words); a name matching neither is `unknown` (treated as write by guards). */
export function classifyHostedToolEffect(
  name: string,
  patterns: HostedToolEffectPatterns
): HostedToolEffect {
  // Normalize tool names to the separator used by the policy patterns.
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('-', '_');
  const matches = (sources: string[]) =>
    sources.some((source) => new RegExp(source, 'i').test(words));
  if (matches(patterns.write)) return 'write';
  if (matches(patterns.read)) return 'read';
  return 'unknown';
}
