/**
 * Pure marker parser and note formatter for Shared Thought Space voice outputs.
 *
 * Extracts optional inline visual cues (`[[highlight:id1,id2]]`,
 * `[[open_shelf:id]]`, `[[open_artifact:id]]`) so speech synthesis speaks only
 * clean natural text while synchronized visual cues drive the canvas.
 */

import type { ThoughtBackgroundNote } from '@agent/shared-interaction';

export interface ParsedDialogueCues {
  spokenText: string;
  highlightIds: string[];
  openShelfIds: string[];
  openArtifactIds: string[];
}

const CUE_PATTERN = /\[\[(highlight|open_shelf|open_artifact):([^\]]+)\]\]/gu;

function pushSplitIds(target: string[], seen: Set<string>, raw: string): void {
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    target.push(trimmed);
  }
}

/**
 * Strip inline cue tags from an assistant utterance chunk and return both the
 * speakable text and deduplicated visual cues.
 */
export function extractDialogueCuesFromText(text: string): ParsedDialogueCues {
  const highlightIds: string[] = [];
  const openShelfIds: string[] = [];
  const openArtifactIds: string[] = [];
  const seenHighlight = new Set<string>();
  const seenShelf = new Set<string>();
  const seenArtifact = new Set<string>();

  const stripped = text.replace(CUE_PATTERN, (_full, kind: string, payload: string) => {
    if (kind === 'highlight') {
      pushSplitIds(highlightIds, seenHighlight, payload);
    } else if (kind === 'open_shelf') {
      pushSplitIds(openShelfIds, seenShelf, payload);
    } else if (kind === 'open_artifact') {
      pushSplitIds(openArtifactIds, seenArtifact, payload);
    }
    return '';
  });

  return {
    spokenText: stripped.replace(/[ \t]{2,}/gu, ' ').trim(),
    highlightIds,
    openShelfIds,
    openArtifactIds,
  };
}

/**
 * Format a background worker note into a structured English injection block
 * shared by Kyberion Native prompts and external Realtime API channels.
 */
export function formatBackgroundNoteMessage(note: ThoughtBackgroundNote): string {
  const refs = note.related_node_ids?.length ? ` related=${note.related_node_ids.join(',')}` : '';
  const urgency = note.urgency ? ` urgency=${note.urgency}` : '';
  return `[BACKGROUND_NOTE id=${note.note_id} source=${note.source}${refs}${urgency}]\n${note.text}`;
}
