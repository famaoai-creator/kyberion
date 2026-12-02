import { withExecutionContext } from '@agent/core/authority';
import type { NeedsYouOperatorGateInput } from '@agent/core/surface/needs-you';
import { listBrowserOperatorGates } from '@agent/shared-vision/browser-operator-delegation';

/**
 * Browser-operator jobs (BOD) paused on a person — question, confirm, human
 * actuation — as needs-you inputs (APPR-05). Read-only: it never resumes,
 * answers or approves; the queue card only points at the governed path. Scope
 * is applied by the one needs-you builder (`narrowNeedsYouItem`): a job with no
 * tenant is system custody, admitted only by the system / all-company view.
 */
export function listConciergeOperatorGates(): NeedsYouOperatorGateInput[] {
  try {
    return withExecutionContext('sovereign_concierge', () => listBrowserOperatorGates());
  } catch {
    // Advisory source: an unreadable job store leaves the gates out, not the queue.
    return [];
  }
}
