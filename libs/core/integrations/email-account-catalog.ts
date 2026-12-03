import { safeExec } from '../secure-io.js';
import { coreSeamCatalog, createSeam, type SeamProviderMetadata } from '../seam.js';
import { parseSafeJsonObjectInput } from '../foundation/safe-json.js';

/** Provider IDs are open-ended so a new account connector does not require a core type change. */
export type EmailAccountId = string;

export type EmailAccountOperation = 'send' | 'draft' | 'reply' | 'reply-all' | 'list' | 'archive';

export interface EmailAccountProviderCandidate {
  id: EmailAccountId;
  display_name: string;
  adapter_id: string;
  status: 'ready' | 'needs_setup' | 'unsupported';
  selectable: boolean;
  reason: string;
  capabilities: EmailAccountOperation[];
}

const EMAIL_CAPABILITIES: EmailAccountOperation[] = [
  'send',
  'draft',
  'reply',
  'reply-all',
  'list',
  'archive',
];

export type GmailReadinessCode =
  'ready' | 'not_authenticated' | 'token_invalid' | 'token_unverified' | 'status_unavailable';

export interface GmailReadiness {
  ready: boolean;
  code: GmailReadinessCode;
  reason: string;
}

const GMAIL_READY_REASON = 'Gmail account is authenticated and ready.';

/**
 * Readiness follows the token's validity, not the mere presence of a credential
 * file: `gws auth status` reports `token_valid` (true/false) and, on refusal, a
 * `token_error` such as `invalid_grant`. No network call is made here — only the
 * status `gws` already produced is interpreted. A credential whose validity was
 * not reported is `token_unverified` (not ready) until a check proves it.
 */
export function evaluateGmailAuthStatus(raw: string): GmailReadiness {
  let parsed: Record<string, unknown> | null | undefined;
  try {
    parsed = parseSafeJsonObjectInput(raw, 'Gmail auth status') as
      Record<string, unknown> | null | undefined;
  } catch {
    return {
      ready: false,
      code: 'status_unavailable',
      reason: 'Gmail auth status could not be read (status_unavailable).',
    };
  }
  const hasCredential = Boolean(
    (parsed?.auth_method && parsed.auth_method !== 'none') ||
    parsed?.token_cache_exists ||
    parsed?.encrypted_credentials_exists ||
    parsed?.plain_credentials_exists
  );
  if (!hasCredential) {
    return {
      ready: false,
      code: 'not_authenticated',
      reason: 'Authenticate Gmail before runtime use.',
    };
  }
  if (parsed?.token_valid === false) {
    const error = typeof parsed.token_error === 'string' ? parsed.token_error : '';
    const detail = /invalid_grant/iu.test(error) ? 'invalid_grant' : 'token rejected';
    return {
      ready: false,
      code: 'token_invalid',
      reason: `Gmail credentials exist but the token is not valid (${detail}); sign in again with \`gws auth login\`.`,
    };
  }
  if (parsed?.token_valid !== true) {
    return {
      ready: false,
      code: 'token_unverified',
      reason:
        'Gmail credentials exist but the token is unverified (token_unverified); run `gws auth status` or re-authenticate.',
    };
  }
  return { ready: true, code: 'ready', reason: GMAIL_READY_REASON };
}

export function isGmailAuthStatusReady(raw: string): boolean {
  return evaluateGmailAuthStatus(raw).ready;
}

function gmailReadiness(): GmailReadiness {
  try {
    return evaluateGmailAuthStatus(
      safeExec('gws', ['auth', 'status'], { timeoutMs: 5_000, maxOutputMB: 1 }) || '{}'
    );
  } catch {
    // An optional provider CLI must not make the adapter registry unusable.
    // The account remains needs_setup until a later readiness probe succeeds.
    return {
      ready: false,
      code: 'status_unavailable',
      reason: 'Gmail auth status is unavailable (status_unavailable); is `gws` installed?',
    };
  }
}

export interface EmailAccountDescriptor {
  id: EmailAccountId;
  display_name: string;
  status: EmailAccountProviderCandidate['status'];
  selectable: boolean;
  reason: string;
  capabilities: EmailAccountOperation[];
}

const emailAccountProviderSeam = createSeam<EmailAccountDescriptor>({
  key: 'email-account-provider',
  multiplicity: 'named',
  catalog: coreSeamCatalog,
  owner: 'libs/core/integrations/email-account-catalog.ts',
});

export function registerEmailAccountProvider(
  descriptor: EmailAccountDescriptor,
  metadata: SeamProviderMetadata = {
    provenance: 'builtin',
    source: 'libs/core/integrations/email-account-catalog.ts',
  }
): () => void {
  return emailAccountProviderSeam.register(
    descriptor.id,
    {
      ...descriptor,
      capabilities: [...descriptor.capabilities],
    },
    metadata
  );
}

export function listEmailAccountProviders(): EmailAccountProviderCandidate[] {
  const gmail = gmailReadiness();
  return emailAccountProviderSeam.list().map(({ implementation: descriptor }) => {
    const isGmail = descriptor.id === 'gmail';
    const ready = isGmail && gmail.ready;
    return {
      ...descriptor,
      adapter_id: `email.account.${descriptor.id}`,
      status: ready ? 'ready' : descriptor.status,
      reason: isGmail && gmail.code !== 'not_authenticated' ? gmail.reason : descriptor.reason,
      capabilities: [...descriptor.capabilities],
    };
  });
}

registerEmailAccountProvider({
  id: 'gmail',
  display_name: 'Gmail',
  status: 'needs_setup',
  selectable: true,
  reason: 'Authenticate Gmail before runtime use.',
  capabilities: [...EMAIL_CAPABILITIES],
});
registerEmailAccountProvider({
  id: 'outlook',
  display_name: 'Outlook / Microsoft 365',
  status: 'needs_setup',
  selectable: true,
  reason: 'Authenticate Microsoft 365 CLI before runtime use.',
  capabilities: [...EMAIL_CAPABILITIES],
});
registerEmailAccountProvider({
  id: 'yahoo',
  display_name: 'Yahoo Mail',
  status: 'needs_setup',
  selectable: false,
  reason: 'Yahoo Mail needs an OAuth/IMAP connector before runtime use.',
  capabilities: [...EMAIL_CAPABILITIES],
});
