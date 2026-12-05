import { describe, it, expect } from 'vitest';
import {
  buildUserFacingError,
  classifyError,
  explainPolicyViolation,
  formatClassification,
  getRuleIds,
} from './error-classifier.js';

describe('error-classifier', () => {
  describe('basic shape', () => {
    it('returns "unknown" for an empty error', () => {
      expect(classifyError('').category).toBe('unknown');
      expect(classifyError(new Error('')).category).toBe('unknown');
    });

    it('truncates long messages', () => {
      const long = 'x'.repeat(2000);
      const c = classifyError(long);
      expect(c.detail.length).toBeLessThanOrEqual(501);
      expect(c.detail.endsWith('…')).toBe(true);
    });

    it('exposes a stable list of rule ids', () => {
      const ids = getRuleIds();
      expect(ids.length).toBeGreaterThan(10);
      expect(new Set(ids).size).toBe(ids.length); // no duplicates
    });
  });

  describe('governance + tier rules', () => {
    it('classifies tier-guard violations', () => {
      const c = classifyError(new Error('TIER_VIOLATION: cannot read confidential from public'));
      expect(c.category).toBe('tier_violation');
      expect(c.ruleId).toBe('kyberion.tier-guard');
    });

    it('classifies path-scope policy denials', () => {
      const c = classifyError(
        "[POLICY_VIOLATION] Persona 'worker' with authority role 'forks' is NOT authorized to write to '/x'."
      );
      expect(c.category).toBe('permission_denied');
      expect(c.ruleId).toBe('kyberion.path-scope');
    });

    it('classifies a missing Playwright browser revision with the install fix', () => {
      const c = classifyError(
        "browserType.launchPersistentContext: Executable doesn't exist at /opt/pw-browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell"
      );
      expect(c.category).toBe('missing_dependency');
      expect(c.ruleId).toBe('kyberion.playwright-browser-missing');
      expect(c.remediation).toContain('pnpm env:bootstrap --manifest kyberion-toolchain --apply');
    });

    it('points an unset operator persona at the shell export', () => {
      const c = classifyError(
        "[POLICY_VIOLATION] Persona 'unknown' with authority role 'forks' is NOT authorized to write to '/x'."
      );
      expect(c.category).toBe('permission_denied');
      expect(c.ruleId).toBe('kyberion.path-scope-persona-unset');
      expect(c.remediation).toContain('export KYBERION_BASE_ROLE=sovereign');
    });

    it('classifies project-root path violations', () => {
      const c = classifyError("[POLICY_VIOLATION] Path outside project root: '/tmp/foo'");
      expect(c.category).toBe('permission_denied');
      expect(c.ruleId).toBe('kyberion.path-scope');
    });

    it('classifies approval gate', () => {
      const c = classifyError(new Error('approval required to proceed'));
      expect(c.category).toBe('governance_block');
    });

    it('classifies generic policy violations that are not path-scope denials', () => {
      const c = classifyError(
        'POLICY_VIOLATION: network fetch is not allowed by policy for this role'
      );
      expect(c.category).toBe('governance_block');
      expect(c.ruleId).toBe('kyberion.policy-violation');
    });
  });

  describe('credential execution policy', () => {
    it('classifies a missing tenant binding as a governed dispatch requirement', () => {
      const result = classifyError(
        '[CREDENTIAL_BINDING_REQUIRED] Tenant credentials require a trusted binding'
      );
      expect(result).toMatchObject({
        category: 'governance_block',
        ruleId: 'credential.binding-required',
      });
      expect(result.remediation).toContain('WorkItem dispatch');
      expect(result.repairAction).toContain('bindTask');
    });

    it.each(['SCOPE_DENIED', 'OWNER_DENIED'])(
      'keeps %s distinct from missing credentials',
      (code) => {
        const result = classifyError('[CREDENTIAL_' + code + '] Invalid tenant or cached client');
        expect(result).toMatchObject({
          category: 'governance_block',
          ruleId: 'credential.scope-denied',
        });
        expect(result.remediation).toContain('conflicting context');
        expect(result.remediation).not.toContain('API key');
      }
    );
  });

  describe('auth / secret rules', () => {
    it('classifies invalid api key', () => {
      const c = classifyError(new Error('Invalid API key'));
      expect(c.category).toBe('auth');
    });

    it('classifies 401', () => {
      const c = classifyError('HTTP 401 unauthorized');
      expect(c.category).toBe('auth');
    });

    it('classifies missing secret', () => {
      const c = classifyError('secret not found in keychain');
      expect(c.category).toBe('missing_secret');
    });
  });

  describe('network rules', () => {
    it('classifies ETIMEDOUT by code', () => {
      const err = new Error('connect timeout') as NodeJS.ErrnoException;
      err.code = 'ETIMEDOUT';
      expect(classifyError(err).category).toBe('timeout');
    });

    it('classifies ENOTFOUND by code', () => {
      const err = new Error('getaddrinfo failed') as NodeJS.ErrnoException;
      err.code = 'ENOTFOUND';
      expect(classifyError(err).category).toBe('network');
    });

    it('classifies ECONNREFUSED by message', () => {
      expect(classifyError('ECONNREFUSED 127.0.0.1:9999').category).toBe('network');
    });

    it('classifies 429 rate limit', () => {
      expect(classifyError('429 Too Many Requests').category).toBe('rate_limit');
    });

    it('recognizes browser permission denial when a timestamp contains the digits 429', () => {
      expect(
        classifyError(
          'browserType.launch: Browser logs:\n[1204/144338.255429:WARNING] DNS config watch failed to start.\n[FATAL] bootstrap_check_in: Permission denied (1100)'
        ).category
      ).toBe('permission_denied');
    });

    it('classifies provider-specific timeouts', () => {
      const c = classifyError('[shell-claude-cli] timed out after 300000ms');
      expect(c.category).toBe('timeout');
      expect(c.ruleId).toBe('provider.timeout');
    });
  });

  describe('dependency rules', () => {
    it('classifies missing binary (ENOENT spawn)', () => {
      expect(classifyError('spawn playwright ENOENT').category).toBe('missing_dependency');
    });

    it('classifies playwright not installed', () => {
      expect(classifyError('playwright not installed').category).toBe('missing_dependency');
    });

    it('classifies MODULE_NOT_FOUND by code', () => {
      const err = new Error('Cannot find module foo') as NodeJS.ErrnoException;
      err.code = 'MODULE_NOT_FOUND';
      expect(classifyError(err).category).toBe('missing_dependency');
    });

    it('classifies missing Kyberion capabilities', () => {
      const c = classifyError("capability 'browser-actuator' unavailable for this runtime");
      expect(c.category).toBe('missing_dependency');
      expect(c.ruleId).toBe('kyberion.capability-missing');
    });
  });

  describe('resource rules', () => {
    it('classifies EADDRINUSE', () => {
      const err = new Error('listen EADDRINUSE :3000') as NodeJS.ErrnoException;
      err.code = 'EADDRINUSE';
      expect(classifyError(err).category).toBe('resource_unavailable');
    });

    it('classifies ENOSPC', () => {
      expect(classifyError('ENOSPC: no space left on device').category).toBe(
        'resource_unavailable'
      );
    });

    it('classifies EACCES', () => {
      expect(classifyError('EACCES: permission denied').category).toBe('permission_denied');
    });
  });

  describe('input rules', () => {
    it('classifies schema validation', () => {
      expect(classifyError('schema validation failed at /steps/0').category).toBe('invalid_input');
    });

    it('classifies raw schema validator messages', () => {
      const c = classifyError("data/steps/0 must have required property 'op'");
      expect(c.category).toBe('invalid_input');
      expect(c.ruleId).toBe('input.schema');
    });

    it('classifies unsupported pipeline op', () => {
      const c = classifyError('Unsupported pipeline op: system:terraform');
      expect(c.category).toBe('invalid_input');
      expect(c.ruleId).toBe('input.unsupported-op');
      expect(c.remediation).toContain('modeling-actuator');
      expect(c.remediation).toContain('wisdom:deploy_release');
    });

    it('classifies json parse', () => {
      expect(classifyError(new Error('Unexpected token } in JSON at position 42')).category).toBe(
        'invalid_input'
      );
    });
  });

  describe('mission rules', () => {
    it('classifies mission not found', () => {
      expect(classifyError('Mission MSN-FOO not found.').category).toBe('mission_not_found');
    });
  });

  describe('input shapes', () => {
    it('handles string input', () => {
      expect(classifyError('Cannot find module foo').category).toBe('missing_dependency');
    });

    it('handles { message, code } object', () => {
      expect(classifyError({ message: 'connect failed', code: 'ECONNREFUSED' }).category).toBe(
        'network'
      );
    });

    it('handles weird input gracefully', () => {
      expect(classifyError(null).category).toBe('unknown');
      expect(classifyError(undefined).category).toBe('unknown');
      expect(classifyError(42).category).toBe('unknown');
    });
  });

  describe('formatClassification', () => {
    it('formats with category, label, remediation, detail', () => {
      const c = classifyError('429 Too Many Requests');
      const s = formatClassification(c);
      expect(s).toContain('[rate_limit]');
      expect(s).toContain('Rate limit');
      expect(s).toContain('→');
      expect(s).toContain('detail:');
    });
  });

  describe('buildUserFacingError', () => {
    it('hides internal message text and renders locale-aware guidance', () => {
      const envelope = buildUserFacingError(new Error('database exploded: secret=abc123'), {
        locale: 'ja',
        surface: 'chronos',
        traceId: 'trace-123',
      });

      expect(envelope.title).toBe('問題が発生しました');
      expect(envelope.body).toContain('chronos:');
      expect(envelope.body).not.toContain('abc123');
      expect(envelope.body).not.toContain('database exploded');
      expect(envelope.nextAction).toBe('もう一度やり直してください。');
      expect(envelope.traceLine).toBe('trace trace-123');
    });
  });
});

describe('explainPolicyViolation', () => {
  it('diagnoses project scope denial', () => {
    const d = explainPolicyViolation(
      "[POLICY_VIOLATION] Persona 'developer' is not authorized for project 'acme_prime'."
    );
    expect(d.violationType).toBe('project_scope_denied');
    expect(d.requiredRole).toBeTruthy();
    expect(d.repairSteps.length).toBeGreaterThan(0);
    expect(d.repairSteps[0]).toContain('KYBERION_BASE_ROLE');
  });

  it('diagnoses path scope denial', () => {
    const d = explainPolicyViolation(
      '[POLICY_VIOLATION] Write rejected by path-scope-policy: path is outside project root.'
    );
    expect(d.violationType).toBe('path_scope_denied');
    expect(d.repairSteps.some((s) => s.includes('active/missions'))).toBe(true);
  });

  it('diagnoses approval required', () => {
    const d = explainPolicyViolation('approval_required: enforceApprovalGate blocked this action');
    expect(d.violationType).toBe('approval_required');
    expect(d.repairSteps.some((s) => s.includes('pnpm kyberion approvals'))).toBe(true);
  });

  it('diagnoses tenant broker expired', () => {
    const d = explainPolicyViolation(
      '[POLICY_VIOLATION] tenant.broker_expired: broker grant from acme_main to acme_prime has expired'
    );
    expect(d.violationType).toBe('tenant_broker_expired');
    expect(d.requiredAuthority).toBe('CROSS_TENANT_BROKER');
  });

  it('diagnoses tenant broker missing', () => {
    const d = explainPolicyViolation(
      '[POLICY_VIOLATION] cross-tenant broker missing for tenant acme_sec'
    );
    expect(d.violationType).toBe('tenant_broker_missing');
    expect(d.repairSteps.some((s) => s.includes('cross-tenant-broker.json'))).toBe(true);
  });

  it('diagnoses tier access denial', () => {
    const d = explainPolicyViolation(
      '[POLICY_VIOLATION] tier guard denied write to knowledge/confidential/project-x/'
    );
    expect(d.violationType).toBe('tier_access_denied');
    expect(d.requiredAuthority).toBe('KNOWLEDGE_WRITE');
  });

  it('falls back gracefully for unrecognized violations', () => {
    const d = explainPolicyViolation('[POLICY_VIOLATION] some unknown rule was triggered');
    expect(d.violationType).toBe('unknown_policy_violation');
    expect(d.repairSteps.length).toBeGreaterThan(0);
    expect(d.explanation).toBeTruthy();
  });
});
