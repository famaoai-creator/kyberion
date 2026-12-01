import * as React from 'react';

interface Wait {
  item_id: string;
  title?: string;
  predecessor_item_id: string;
  predecessor_title?: string;
  reason: string;
}

const nextActions: Readonly<Partial<Record<string, readonly [string, string]>>> = {
  predecessor_unavailable: [
    'chronos_dependency_check_link',
    'Check the dependency link in the Project plan.',
  ],
  predecessor_incomplete: [
    'chronos_dependency_finish_predecessor',
    'Check the status of the preceding work.',
  ],
  acceptance_missing: [
    'chronos_dependency_review_delivery',
    'Check the preceding submission and its acceptance evidence.',
  ],
  convergence_missing: [
    'chronos_dependency_check_merge',
    'Check whether the change is on main or was reverted.',
  ],
  convergence_reverted: [
    'chronos_dependency_review_revert',
    'Review the revert before resuming the dependent work.',
  ],
  evidence_unverified: [
    'chronos_dependency_check_receipts',
    'Compare the recorded receipts with the preceding delivery.',
  ],
};

export function ProjectDependencyWaits({
  waits,
  mt,
}: {
  waits?: readonly Wait[];
  mt: (key: string, fallback: string) => string;
}) {
  if (!waits?.length) return null;
  return (
    <details>
      <summary>
        {mt('chronos_dependency_waits', 'Waiting on dependencies')} ({waits.length})
      </summary>
      <ul className="kb-list">
        {waits.map((wait) => {
          const action = Object.hasOwn(nextActions, wait.reason)
            ? nextActions[wait.reason]
            : undefined;
          return (
            <li key={`${wait.item_id}:${wait.predecessor_item_id}`} className="kb-list__item">
              <div className="kb-list__body">
                <strong>{wait.title ?? wait.item_id}</strong>
                <span>{mt(`chronos_dependency_${wait.reason}`, wait.reason === 'convergence_reverted' ? 'The preceding change was reverted on main' : 'Check dependency evidence')}</span>
                <span className="kb-list__meta">
                  {mt('chronos_dependency_predecessor', 'Predecessor')}{' '}
                  {wait.predecessor_title ? <>{wait.predecessor_title} · </> : null}
                  <code>{wait.predecessor_item_id}</code>
                  {wait.title ? (
                    <>
                      {' '}
                      / <code>{wait.item_id}</code>
                    </>
                  ) : null}
                </span>
                {action ? <span>{mt(...action)}</span> : null}
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
