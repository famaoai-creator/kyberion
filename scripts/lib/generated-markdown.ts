/**
 * Shared normalisation for generated Markdown documents (table padding),
 * kept outside any generator so generators never import each other.
 */
export function normalizeGeneratedDocument(document: string): string {
  return document
    .split('\n')
    .map((line) => {
      if (!line.trimStart().startsWith('|')) return line;
      const cells = line
        .trim()
        .split('|')
        .map((cell) => cell.trim());
      if (cells.length < 3) return line.trimEnd();
      if (cells.slice(1, -1).every((cell) => /^-+$/u.test(cell))) {
        return `| ${cells
          .slice(1, -1)
          .map(() => '---')
          .join(' | ')} |`;
      }
      return `| ${cells.slice(1, -1).join(' | ')} |`;
    })
    .join('\n');
}
