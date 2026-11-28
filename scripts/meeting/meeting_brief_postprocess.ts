import { randomUUID } from 'node:crypto';
import { getRegisteredEnvText } from '@agent/core/foundation';
import { physicalScopedPath } from '@agent/core/physical-namespace';
import { pathResolver } from '@agent/core/path-resolver';
import { safePublishExclusiveFileSync } from '@agent/core/secure-io';

const MAX_TRANSCRIPT_BYTES = 256 * 1024;

export function createMeetingBriefTranscript() {
  const lines: string[] = [];
  let bytes = 0;
  let overflow = false;
  return {
    append(text: string) {
      const line = text.trim();
      if (!line || overflow) return;
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > MAX_TRANSCRIPT_BYTES) {
        overflow = true;
        return;
      }
      lines.push(line);
    },
    read() {
      if (overflow)
        throw new Error(
          '[MEETING_TRANSCRIPT_LIMIT] Caption capture exceeded the postprocess limit'
        );
      return lines.join('\n');
    },
  };
}

export async function postprocessMeetingBrief(transcript: string) {
  if (!transcript.trim()) return { status: 'no_captions' } as const;
  const owner = getRegisteredEnvText('KYBERION_NHI_ID')?.trim();
  if (!owner) throw new Error('[MEETING_BRIEF_OWNER_REQUIRED] Select your configured owner');
  const transcriptPath = physicalScopedPath(
    'active/shared/artifacts',
    { tier: 'personal', scope_kind: 'system', nhi_id: owner },
    'task-scenarios',
    randomUUID(),
    'meeting-transcript.txt'
  );
  safePublishExclusiveFileSync(pathResolver.rootResolve(transcriptPath), transcript);
  try {
    const { executeReviewedTaskScenario } = await import('../task/task_run.js');
    const result = await executeReviewedTaskScenario('meeting-action-items', {
      transcript_path: transcriptPath,
    });
    return { ...result, transcript_path: transcriptPath };
  } catch {
    return { status: 'postprocess_unavailable', transcript_path: transcriptPath } as const;
  }
}
