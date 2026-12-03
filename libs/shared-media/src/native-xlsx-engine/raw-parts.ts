/**
 * Carry the source package's raw parts into a regenerated XLSX without
 * corrupting it.
 *
 * The engine regenerates [Content_Types].xml, _rels/.rels, the workbook and its
 * relationships. A raw part copied in verbatim is only valid when something
 * still points at it (a relationship) and the package declares its content
 * type. Parts the regenerated workbook no longer references — calcChain.xml,
 * Google Sheets `xl/metadata`, … — are left out: Excel asks to repair a
 * package with a part that has no content type, and a stale calcChain
 * describes formulas the new sheets may not have.
 */
import type AdmZip from 'adm-zip';
import * as path from 'path';

const CONTENT_TYPES = '[Content_Types].xml';
const ROOT_RELS = '_rels/.rels';
const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
/** Root relationships the engine writes itself. */
const GENERATED_ROOT_TYPES = new Set([
  `${RT}/officeDocument`,
  'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
  `${RT}/extended-properties`,
]);

interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return m?.[1] ?? m?.[2];
}

function decodeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseRelationships(xml: string): Relationship[] {
  const rels: Relationship[] = [];
  for (const m of xml.matchAll(/<Relationship\s[^>]*?\/?>/g)) {
    const tag = m[0];
    const id = attr(tag, 'Id');
    const type = attr(tag, 'Type');
    const target = attr(tag, 'Target');
    if (!id || !type || !target) continue;
    rels.push({
      id,
      type: decodeAttr(type),
      target: decodeAttr(target),
      external: attr(tag, 'TargetMode') === 'External',
    });
  }
  return rels;
}

/** `xl/worksheets/_rels/sheet1.xml.rels` → `xl/worksheets/sheet1.xml` ('' for the root). */
function relsSource(relsPath: string): string | undefined {
  if (relsPath === ROOT_RELS) return '';
  const m = relsPath.match(/^(.*?)_rels\/([^/]+)\.rels$/);
  return m ? `${m[1]}${m[2]}` : undefined;
}

function resolveTarget(source: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  return path.posix.normalize(path.posix.join(path.posix.dirname(source), target));
}

function readContentTypes(xml = '') {
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const [tag, kind] of xml.matchAll(/<(Default|Override)\s[^>]*\/>/g)) {
    const type = attr(tag, 'ContentType');
    if (!type) continue;
    if (kind === 'Default') {
      const extension = attr(tag, 'Extension');
      if (extension) defaults.set(extension.toLowerCase(), decodeAttr(type));
      continue;
    }
    const partName = attr(tag, 'PartName');
    if (partName) overrides.set(decodeAttr(partName), decodeAttr(type));
  }
  return { defaults, overrides };
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Add the raw parts that are still reachable from the package's relationships,
 * keep the source's extra root relationships (e.g. a sensitivity docMark) whose
 * targets are carried, and declare a content type for every part added.
 */
export function injectReachableRawParts(
  zip: AdmZip,
  rawParts: Record<string, string> | undefined
): string[] {
  if (!rawParts) return [];
  const parts = rawParts;
  const read = (name: string): string | undefined =>
    rawParts[name] ? Buffer.from(rawParts[name], 'base64').toString('utf8') : undefined;
  const sourceContentTypes = read(CONTENT_TYPES);
  const has = (name: string) => Boolean(zip.getEntry(name));
  const replace = (name: string, text: string) => {
    if (has(name)) zip.deleteFile(name);
    zip.addFile(name, Buffer.from(text, 'utf8'));
  };

  // 1. Root relationships the engine does not write itself (docMark, custom XML, …).
  const sourceRootRels = read(ROOT_RELS);
  if (sourceRootRels && has(ROOT_RELS)) {
    const extras = parseRelationships(sourceRootRels).filter(
      (r) =>
        !r.external && !GENERATED_ROOT_TYPES.has(r.type) && rawParts[resolveTarget('', r.target)]
    );
    if (extras.length > 0) {
      const current = zip.getEntry(ROOT_RELS)!.getData().toString('utf8');
      const used = new Set(parseRelationships(current).map((r) => r.id));
      let seq = used.size + 1;
      let added = '';
      for (const r of extras) {
        while (used.has(`rId${seq}`)) seq++;
        const id = `rId${seq}`;
        used.add(id);
        added += `  <Relationship Id="${id}" Type="${escapeAttr(r.type)}" Target="${escapeAttr(r.target)}"/>\n`;
      }
      replace(ROOT_RELS, current.replace('</Relationships>', `${added}</Relationships>`));
    }
  }

  // Visit each present part and relationship file once, including sidecars of
  // parts added during traversal.
  const present = new Set(zip.getEntries().map((entry) => entry.entryName));
  const queue = [...present];
  const added: string[] = [];
  function addRaw(name: string) {
    if (!Object.hasOwn(parts, name) || present.has(name)) return;
    zip.addFile(name, Buffer.from(parts[name], 'base64'));
    present.add(name);
    queue.push(name);
    added.push(name);
  }
  for (let i = 0; i < queue.length; i++) {
    const name = queue[i];
    const source = relsSource(name);
    if (source === undefined) {
      if (name !== CONTENT_TYPES) {
        addRaw(
          path.posix.join(path.posix.dirname(name), '_rels', path.posix.basename(name) + '.rels')
        );
      }
      continue;
    }
    if (source && !present.has(source)) continue;
    const entry = zip.getEntry(name);
    if (!entry) continue;
    for (const relationship of parseRelationships(entry.getData().toString('utf8'))) {
      if (!relationship.external) addRaw(resolveTarget(source, relationship.target));
    }
  }

  // 3. Declare content types for the added parts.
  const ctEntry = zip.getEntry(CONTENT_TYPES);
  if (ctEntry) {
    const declared = ctEntry.getData().toString('utf8');
    const generated = readContentTypes(declared);
    const source = readContentTypes(sourceContentTypes);
    const additions: string[] = [];
    for (const name of added) {
      if (relsSource(name) !== undefined) continue;
      const partName = `/${name}`;
      const extension = path.posix.extname(name).slice(1).toLowerCase();
      const generatedDefault = generated.defaults.get(extension);
      if (generated.overrides.has(partName)) continue;
      const sourceOverride = source.overrides.get(partName);
      const sourceDefault = source.defaults.get(extension);
      if (
        !sourceOverride &&
        generatedDefault &&
        (!sourceDefault || sourceDefault === generatedDefault)
      ) {
        continue;
      }
      const type = sourceOverride ?? sourceDefault ?? 'application/octet-stream';
      additions.push(
        `  <Override PartName="${escapeAttr(partName)}" ContentType="${escapeAttr(type)}"/>`
      );
    }
    if (additions.length) {
      replace(CONTENT_TYPES, declared.replace('</Types>', `\n${additions.join('\n')}\n</Types>`));
    }
  }
  return added;
}
