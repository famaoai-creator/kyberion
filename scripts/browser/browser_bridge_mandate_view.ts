/**
 * `list_mandates` for the browser bridge host: a read-only view of approved,
 * unexpired task mandates for the Side Panel. Deliberately small: no approval
 * id, status or revocation internals leave the host.
 */
import { listActiveBrowserTaskMandates } from '@agent/shared-vision/browser-task-mandate';
import { withExecutionContext } from '@agent/core/authority';
import { formatWireError } from '@agent/core/contracts/wire-error';

export function listMandatesResponse():
  { ok: true; mandates: Array<Record<string, unknown>> } | { ok: false; error: string } {
  try {
    const mandates = withExecutionContext(
      'sovereign_concierge',
      () => listActiveBrowserTaskMandates(),
      'sovereign'
    ).map((mandate) => ({
      mandate_id: mandate.mandate_id,
      label: mandate.label,
      origins: mandate.origins,
      expires_at: mandate.expires_at,
      ...(mandate.max_amount_jpy ? { max_amount_jpy: mandate.max_amount_jpy } : {}),
      ...(mandate.payees ? { payees: mandate.payees } : {}),
      risk_profile: mandate.risk_profile,
    }));
    return { ok: true, mandates };
  } catch (err) {
    return { ok: false, error: formatWireError(err, 'list_mandates failed') };
  }
}
