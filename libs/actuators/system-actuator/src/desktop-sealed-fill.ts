/**
 * Sealed-handle fill for a focused desktop input (DESK-03 / DESK-04).
 *
 * DESK-03: the handle is opened only inside the typing sink, scoped to
 * `desktop:<focused app>` — the application that actually owns the focused
 * input — so a handle sealed for one app cannot be typed into another.
 * Keystroke is the default so the value never lands on the clipboard; the
 * result carries no plaintext.
 *
 * DESK-04: a handle sealed with role `login` additionally needs a live desktop
 * login lease for that application (`login_lease_id`); the open is then pinned
 * to the `login` role. Nothing is typed when the gate refuses.
 */
import { loadSealedMaterialPublic, withSealedMaterial } from '@agent/core/secret/sealed-material';
import {
  assertDesktopLoginLease,
  desktopSealTarget,
  DESKTOP_LOGIN_ROLE,
} from './desktop-login-lease.js';

export interface SealedFillInteraction {
  sealed_handle?: string;
  login_lease_id?: string;
  input_strategy?: 'keystroke' | 'paste';
}

export interface SealedFillSinks {
  keystroke: (text: string) => unknown;
  paste: (text: string) => unknown;
}

export function fillFocusedInputFromSealedHandle(
  interaction: SealedFillInteraction,
  focusedInput: { application?: string; role?: string },
  sinks: SealedFillSinks
) {
  const application = focusedInput.application || '';
  const target = desktopSealTarget(application);
  const handleId = interaction.sealed_handle || '';
  const loginHandle = loadSealedMaterialPublic(handleId)?.scope.role === DESKTOP_LOGIN_ROLE;
  const leaseId = interaction.login_lease_id;
  if (loginHandle && !leaseId) {
    throw new Error(
      `[DESKTOP_LOGIN_LEASE_REQUIRED] handle ${handleId} is a login-role handle; spawn a desktop login lease for ${application} and pass login_lease_id`
    );
  }
  if (leaseId) assertDesktopLoginLease(leaseId, { application });
  const scope = leaseId ? { target, role: DESKTOP_LOGIN_ROLE } : { target };
  withSealedMaterial(handleId, scope, (plaintext) => {
    if (interaction.input_strategy === 'paste') sinks.paste(plaintext);
    else sinks.keystroke(plaintext);
  });
  return {
    status: 'succeeded',
    results: [{ op: 'type_into_focused_input', status: 'success' }],
    context: {
      sealed_fill: {
        handle_id: interaction.sealed_handle,
        target,
        ...(leaseId ? { login_lease_id: leaseId } : {}),
        input_strategy: interaction.input_strategy === 'paste' ? 'paste' : 'keystroke',
      },
      focused_input: focusedInput,
    },
    total_steps: 1,
  };
}
