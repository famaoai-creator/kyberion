import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import * as path from 'node:path';
import { safeReadFile } from '@agent/core/secure-io';

const rootDir = process.cwd();

function loadJson(filePath: string) {
  return JSON.parse(safeReadFile(path.join(rootDir, filePath), { encoding: 'utf8' }) as string);
}

describe('Computer interaction contract schema', () => {
  it('accepts a governed snapshot request', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const schema = loadJson('knowledge/product/schemas/computer-interaction.schema.json');
    const validate = ajv.compile(schema);

    const payload = {
      version: '0.1',
      kind: 'computer_interaction',
      session_id: 'browser-session-1',
      target: {
        surface_id: 'computer-surface',
        runtime_id: 'browser-runtime-1',
        tab_id: 'tab-1',
        domain: 'app.example.com',
      },
      observation: {
        mode: 'mixed',
        include_screenshot: true,
        include_refs: true,
        include_console: true,
        viewport: {
          width: 1024,
          height: 768,
          scale: 1,
        },
      },
      action: {
        type: 'snapshot',
        timeout_ms: 1500,
      },
      risk: {
        level: 'low',
        requires_approval: false,
        approval_scope: 'none',
      },
    };

    const valid = validate(payload);
    expect(valid, ajv.errorsText(validate.errors)).toBe(true);
  });

  it('accepts a risky publish-style click proposal', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const schema = loadJson('knowledge/product/schemas/computer-interaction.schema.json');
    const validate = ajv.compile(schema);

    const payload = {
      version: '0.1',
      kind: 'computer_interaction',
      session_id: 'browser-session-2',
      action: {
        type: 'click_ref',
        ref: '@publishButton',
      },
      risk: {
        level: 'high',
        reason: 'publishes content to an external service',
        requires_approval: true,
        approval_scope: 'workflow',
      },
    };

    const valid = validate(payload);
    expect(valid, ajv.errorsText(validate.errors)).toBe(true);
  });

  it('accepts a voice input toggle proposal', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const schema = loadJson('knowledge/product/schemas/computer-interaction.schema.json');
    const validate = ajv.compile(schema);

    const payload = {
      version: '0.1',
      kind: 'computer_interaction',
      session_id: 'system-session-voice',
      action: {
        type: 'voice_input_toggle',
        dictation_keycode: 176,
      },
      risk: {
        level: 'medium',
        reason: 'toggles a system-wide dictation shortcut',
        requires_approval: false,
        approval_scope: 'none',
      },
    };

    const valid = validate(payload);
    expect(valid, ajv.errorsText(validate.errors)).toBe(true);
  });

  it('accepts a secret fill with durable identity', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const schema = loadJson('knowledge/product/schemas/computer-interaction.schema.json');
    const validate = ajv.compile(schema);

    const payload = {
      version: '0.1',
      kind: 'computer_interaction',
      session_id: 'browser-session-secret',
      action: {
        type: 'fill_secret_ref',
        ref: '@e1',
        secret_ref: 'GITHUB_TOKEN',
        selector: 'input[name="token"]',
        name: 'API Key',
        role: 'textbox',
        dom_path: 'input[name="token"]',
      },
      risk: {
        level: 'high',
        reason: 'submits a credential',
        requires_approval: true,
        approval_scope: 'workflow',
      },
    };

    const valid = validate(payload);
    expect(valid, ajv.errorsText(validate.errors)).toBe(true);
  });

  it('accepts a sealed-handle desktop fill and rejects a malformed handle (DESK-03)', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(
      loadJson('knowledge/product/schemas/computer-interaction.schema.json')
    );
    const request = (sealed_handle: string) => ({
      version: '0.1',
      kind: 'computer_interaction',
      action: { type: 'type_into_focused_input', sealed_handle },
    });
    const valid = validate(request('SMAT-11111111-1111-1111-1111-111111111111'));
    expect(valid, ajv.errorsText(validate.errors)).toBe(true);
    expect(validate(request('hunter2'))).toBe(false);
  });

  it('accepts a login lease id on a sealed desktop fill and rejects a malformed one (DESK-04)', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(
      loadJson('knowledge/product/schemas/computer-interaction.schema.json')
    );
    const request = (login_lease_id: string) => ({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'type_into_focused_input',
        sealed_handle: 'SMAT-11111111-1111-1111-1111-111111111111',
        login_lease_id,
      },
    });
    const valid = validate(request('DLL-33333333-3333-3333-3333-333333333333'));
    expect(valid, ajv.errorsText(validate.errors)).toBe(true);
    expect(validate(request('lease-1'))).toBe(false);
  });

  it('accepts a TCC pause as a tool_result and keeps the pause shape strict (DESK-01)', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const schema = loadJson('knowledge/product/schemas/computer-interaction.schema.json');
    const validate = ajv.compile(schema.properties.tool_result);
    const pause = {
      kind: 'tcc_accessibility',
      reason: 'macOS Accessibility permission is denied for the host app',
      resume_check: 'macos_permission:accessibility=granted',
      resume_command: 'pnpm kyberion permissions doctor',
      requested_at: '2026-12-01T00:00:00.000Z',
    };
    const result = {
      status: 'awaiting_human_actuation',
      code: 'TCC_ACCESSIBILITY_DENIED',
      pause_kind: 'tcc_accessibility',
      disposition: { delivery: 'not_delivered', retry: 'safe' },
      recovery: { strategy: 'grant_permission_then_resume', retryable: true },
      human_actuation: pause,
    };
    expect(validate(result), ajv.errorsText(validate.errors)).toBe(true);
    expect(validate({ ...result, human_actuation: { ...pause, resume_check: undefined } })).toBe(
      false
    );
    expect(validate({ ...result, status: 'paused' })).toBe(false);
  });

  it('rejects payloads without action', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const schema = loadJson('knowledge/product/schemas/computer-interaction.schema.json');
    const validate = ajv.compile(schema);

    const payload = {
      version: '0.1',
      kind: 'computer_interaction',
      session_id: 'browser-session-3',
    };

    const valid = validate(payload);
    expect(valid).toBe(false);
  });
});
