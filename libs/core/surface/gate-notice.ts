/**
 * Shared gate-notice contract for operator surfaces (APPR-01 / ONB-01).
 *
 * Notices are banners with a CTA. Surfaces must not auto-navigate away from
 * the operator's current work when a gate arrives — the CTA is opt-in.
 */

/**
 * Approval channel of a browser-operator confirm (BR-P2-02). The one place the
 * name lives: the delegation store creates the approval on it and the
 * needs-you builder classifies an approval on it as `browser_operator_confirm`
 * by this structured field, not by its title.
 */
export const BROWSER_OPERATOR_CONFIRM_APPROVAL_CHANNEL = 'browser-operator-confirm';

export type GateNoticeSeverity = 'info' | 'warn' | 'critical';

export type GateNoticeKind =
  | 'approval_pending'
  | 'browser_operator_confirm'
  | 'credential_capture'
  | 'handoff_pending'
  | 'host_permission'
  | 'mfa'
  | 'human_actuation'
  | 'needs_onboarding'
  | 'needs_attention'
  | 'tenant_activation'
  | 'other';

export interface GateNoticeCta {
  label: string;
  /** In-app href (preferred) or copyable command. Exactly one should be set. */
  href?: string;
  command?: string;
}

export interface GateNotice {
  id: string;
  kind: GateNoticeKind;
  severity: GateNoticeSeverity;
  title: string;
  body?: string;
  source: string;
  cta: GateNoticeCta;
  created_at: string;
  correlation_id?: string;
}

export interface GateNoticeInput {
  id: string;
  kind: GateNoticeKind;
  severity: GateNoticeSeverity;
  title: string;
  body?: string;
  source: string;
  cta: GateNoticeCta;
  created_at?: string | Date;
  correlation_id?: string;
}

export function createGateNotice(input: GateNoticeInput): GateNotice {
  const title = input.title.trim();
  if (!title) throw new Error(`[GATE_NOTICE] title required`);
  if (!input.id.trim()) throw new Error(`[GATE_NOTICE] id required`);
  if (!input.source.trim()) throw new Error(`[GATE_NOTICE] source required`);
  const label = input.cta?.label?.trim();
  if (!label) throw new Error(`[GATE_NOTICE] cta.label required`);
  const href = input.cta.href?.trim();
  const command = input.cta.command?.trim();
  if (!href && !command) {
    throw new Error(`[GATE_NOTICE] cta.href or cta.command required`);
  }
  const created_at =
    input.created_at instanceof Date
      ? input.created_at.toISOString()
      : typeof input.created_at === 'string' && input.created_at.trim()
        ? input.created_at
        : new Date().toISOString();
  return {
    id: input.id.trim(),
    kind: input.kind,
    severity: input.severity,
    title,
    ...(input.body?.trim() ? { body: input.body.trim() } : {}),
    source: input.source.trim(),
    cta: {
      label,
      ...(href ? { href } : {}),
      ...(command ? { command } : {}),
    },
    created_at,
    ...(input.correlation_id ? { correlation_id: input.correlation_id } : {}),
  };
}

/**
 * Invariant for operator UIs: applying a notice must not force navigation.
 * Callers pass whether any auto-navigation API was invoked; this helper
 * encodes the acceptance check used by component tests.
 */
export function assertGateNoticeDidNotYank(navigationCalls: readonly string[]): void {
  if (navigationCalls.length > 0) {
    throw new Error(
      `[GATE_NOTICE_YANK] gate notice must not auto-navigate; saw: ${navigationCalls.join(', ')}`
    );
  }
}
