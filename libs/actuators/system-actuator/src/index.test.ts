import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const safeExec = vi.fn(() => '');
const safeReadFile = vi.fn(() => '{}');
const loadJson = vi.fn((filePath: string) => JSON.parse(String(safeReadFile(filePath))));
const DEFAULT_MAX_PIPELINE_STEPS = 1000;
const DEFAULT_PIPELINE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_LOOP_ITERATIONS = 100;
const assertExecutionBounds = vi.fn(
  (
    state: { stepCount: number; startTime: number },
    options: { maxSteps?: number; timeoutMs?: number } = {}
  ) => {
    const maxSteps = options.maxSteps ?? DEFAULT_MAX_PIPELINE_STEPS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_PIPELINE_TIMEOUT_MS;
    if (state.stepCount > maxSteps) {
      throw new Error(`[SAFETY_LIMIT] Exceeded maximum pipeline steps (${maxSteps})`);
    }
    if (Date.now() - state.startTime > timeoutMs) {
      throw new Error(`[SAFETY_LIMIT] Pipeline execution timed out (${timeoutMs}ms)`);
    }
  }
);
const ensureDefaultOpPreflight = vi.fn();
const runOpPreflight = vi.fn(async () => ({
  decision: 'allow' as const,
  input: {},
  listener_ids: [],
  guard_ids: [],
}));
const withinLoopBounds = vi.fn(
  (iteration: number, maxIterations?: number) =>
    iteration < (maxIterations ?? DEFAULT_MAX_LOOP_ITERATIONS)
);
const safeWriteFile = vi.fn();
const safeMkdir = vi.fn();
const safeExistsSync = vi.fn(() => false);
const safeStat = vi.fn(() => ({ isDirectory: () => false }));
const assertSafeRepositoryPath = vi.fn(
  (filePath: string, options?: { rootDir?: string }): string => {
    const resolved = path.resolve(String(filePath));
    const roots = [options?.rootDir || '/tmp/kyberion', process.cwd()].map((root) =>
      path.resolve(root)
    );
    if (!roots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) {
      throw new Error(
        `[RESOURCE_PATH_SCOPE] resource path is outside the repository root: ${filePath}`
      );
    }
    return resolved;
  }
);
const resolveActiveProfileRoot = vi.fn(() => '/tmp/active-profile');
const derivePipelineStatus = vi.fn((results: Array<{ status: string }>) =>
  results.every((r) => r.status === 'success') ? 'succeeded' : 'failed'
);
const resolveVars = vi.fn((value: any, ctx: Record<string, any>) => {
  if (typeof value !== 'string') {
    return value;
  }
  return value.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_, key: string) => {
    const trimmed = key.trim();
    return trimmed in ctx ? String(ctx[trimmed]) : '';
  });
});
const evaluateCondition = vi.fn(() => false);
const getPathValue = vi.fn((data: any, path: string) =>
  path.split('.').reduce((acc, key) => acc?.[key], data)
);
const resolveWriteArtifactSpec = vi.fn((params: any, ctx: any, resolve: (value: any) => any) => ({
  path: String(resolve(params.path || params.output_path || 'active/shared/tmp/output.txt')),
  content: params.content ?? params.data ?? resolve(params.from ? `{{${params.from}}}` : ''),
}));
const getOpInputContract = vi.fn((domain: string, op: string) => {
  if (domain === 'system' && op === 'open_url') {
    return {
      summary: 'Open a URL on the host.',
      examples: [{ url: 'https://example.com' }],
      schema: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', minLength: 1 },
        },
        additionalProperties: true,
      },
    };
  }
  if (domain === 'system' && ['write_file', 'read_file', 'read_json', 'open_file'].includes(op)) {
    const examplePath =
      op === 'read_json'
        ? 'knowledge/product/config.json'
        : op === 'open_file'
          ? 'knowledge/product/README.md'
          : 'active/shared/tmp/system-note.txt';
    return {
      summary: op === 'write_file' ? 'Write a file on the host.' : `Contract for ${op}.`,
      examples: [{ path: examplePath }],
      schema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', minLength: 1 },
        },
        additionalProperties: true,
      },
    };
  }
  if (domain === 'system' && op === 'app_quit') {
    return {
      summary: 'Quit a host application.',
      examples: [{ application: 'Finder' }],
      schema: {
        type: 'object',
        required: ['application'],
        properties: {
          application: { type: 'string', minLength: 1 },
        },
        additionalProperties: true,
      },
    };
  }
  if (domain === 'system' && op === 'process_kill') {
    return {
      summary: 'Terminate a host process by pid or name.',
      examples: [{ pid: 1234 }, { name: 'Finder' }],
      schema: {
        type: 'object',
        anyOf: [{ required: ['pid'] }, { required: ['name'] }],
        properties: {
          pid: { type: 'number', minimum: 1 },
          name: { type: 'string', minLength: 1 },
          signal: { type: 'string', minLength: 1 },
        },
        additionalProperties: true,
      },
    };
  }
  return null;
});
const validateOpInput = vi.fn((domain: string, op: string, params: any) => {
  if (domain === 'system' && op === 'open_url') {
    const url = typeof params?.url === 'string' ? params.url.trim() : '';
    if (!url) {
      return { valid: false, errors: ['url is required'] };
    }
  }
  if (domain === 'system' && ['write_file', 'read_file', 'read_json', 'open_file'].includes(op)) {
    const path = typeof params?.path === 'string' ? params.path.trim() : '';
    if (!path) {
      return { valid: false, errors: ['path is required'] };
    }
  }
  if (domain === 'system' && op === 'app_quit') {
    const application = typeof params?.application === 'string' ? params.application.trim() : '';
    if (!application) {
      return { valid: false, errors: ['application is required'] };
    }
  }
  if (domain === 'system' && op === 'process_kill') {
    const pid = typeof params?.pid === 'number' ? params.pid : Number.NaN;
    const name = typeof params?.name === 'string' ? params.name.trim() : '';
    if (!Number.isFinite(pid) && !name) {
      return { valid: false, errors: ['pid or name is required'] };
    }
  }
  return { valid: true };
});
const listOpInputContracts = vi.fn((domain: string) => {
  if (domain === 'system') {
    return {
      open_url: getOpInputContract('system', 'open_url'),
      open_file: getOpInputContract('system', 'open_file'),
      read_file: getOpInputContract('system', 'read_file'),
      read_json: getOpInputContract('system', 'read_json'),
      app_quit: getOpInputContract('system', 'app_quit'),
      process_kill: getOpInputContract('system', 'process_kill'),
      write_file: getOpInputContract('system', 'write_file'),
    };
  }
  return {};
});
const suggestClosestStrings = vi.fn((target: string, candidates: string[]) =>
  [...new Set(candidates)].slice(0, 3)
);
const buildUnknownActuatorOpError = vi.fn(
  (domain: string, op: string, extraCandidates: string[] = []) => {
    const knownOps = [...Object.keys(listOpInputContracts(domain)), ...extraCandidates];
    const suggestions = suggestClosestStrings(op, knownOps);
    return new Error(
      suggestions.length > 0
        ? `[UNKNOWN_OP] Unknown op: ${op}. Did you mean: ${suggestions.join(', ')}?`
        : `[UNKNOWN_OP] Unknown op: ${op}`
    );
  }
);
const activateApplication = vi.fn((application: string) =>
  safeExec('osascript', ['-e', `tell application "${application}" to activate`])
);
const launchApplication = vi.fn(() => true);
const setWindowState = vi.fn(() => true);
const performMouseOperation = vi.fn();
const detectFocusedInput = vi.fn(() => {
  const output = String(safeExec('osascript', ['-e', '__detect_focused_input__'])).trimEnd();
  const [application = '', windowTitle = '', role = '', description = '', editableFlag = 'false'] =
    output.split('\n');
  return {
    application,
    windowTitle,
    role,
    description,
    editable: editableFlag.trim().toLowerCase() === 'true',
  };
});
const keystrokeText = vi.fn((text: string) =>
  safeExec('osascript', ['-e', `tell application "System Events" to keystroke "${text}"`])
);
const pasteText = vi.fn((text: string) =>
  safeExec('osascript', [
    '-e',
    `set the clipboard to "${text}"\ntell application "System Events" to keystroke "v" using command down`,
  ])
);
const withSealedMaterial = vi.fn(
  (
    handle: string,
    scope: { target: string },
    sink: (plaintext: string, view: Record<string, unknown>) => unknown
  ) => {
    if (handle === 'SMAT-00000000-0000-0000-0000-000000000000') {
      throw new Error(
        `[SEALED_MATERIAL_SCOPE] handle ${handle} is for target desktop:Mail, not ${scope.target}`
      );
    }
    return sink('s3cret-value', { handle_id: handle });
  }
);
type SystemActionInput = Parameters<typeof import('./index').handleAction>[0];
const pressKey = vi.fn((key: string) => {
  const normalizedKey = key.trim().toLowerCase();
  if (normalizedKey === 'enter' || normalizedKey === 'return') {
    return safeExec('osascript', ['-e', 'tell application "System Events" to key code 36']);
  }
  return safeExec('osascript', [
    '-e',
    `tell application "System Events" to keystroke "${normalizedKey}"`,
  ]);
});
const pressKeyChord = vi.fn((key: string, modifiers: string[] = []) => {
  if (!modifiers.length) return pressKey(key);
  const MODIFIER_DOWN: Record<string, string> = {
    cmd: 'command down',
    command: 'command down',
    ctrl: 'control down',
    control: 'control down',
    alt: 'option down',
    option: 'option down',
    shift: 'shift down',
  };
  const downs = modifiers.map((m) => MODIFIER_DOWN[String(m).toLowerCase()]).filter(Boolean);
  const using = ` using {${downs.join(', ')}}`;
  return safeExec('osascript', [
    '-e',
    `tell application "System Events" to keystroke "${key.trim().toLowerCase()}"${using}`,
  ]);
});
const pressKeyCode = vi.fn((keyCode: number) =>
  safeExec('osascript', ['-e', `tell application "System Events" to key code ${keyCode}`])
);
const toggleDictation = vi.fn((keyCode = 176) => pressKeyCode(keyCode));
const clickAt = vi.fn((x: number, y: number, clickCount = 1) => {
  for (let index = 0; index < clickCount; index += 1) {
    safeExec('osascript', ['-e', `tell application "System Events" to click at {${x}, ${y}}`]);
  }
});
const rightClickAt = vi.fn((x: number, y: number, clickCount = 1) => {
  for (let index = 0; index < clickCount; index += 1) {
    safeExec('osascript', [
      '-e',
      `tell application "System Events" to do shell script "/usr/bin/env cliclick rc:${x},${y}"`,
    ]);
  }
});
const moveMouse = vi.fn((x: number, y: number) =>
  safeExec('osascript', [
    '-e',
    `tell application "System Events" to do shell script "/usr/bin/env cliclick m:${x},${y}"`,
  ])
);
const scrollAt = vi.fn();
const dragFrom = vi.fn();
const runAppleScript = vi.fn((_script: string) => 'applescript-result');
const getScreenSize = vi.fn(() => ({ width: 1920, height: 1080 }));
const getWindowList = vi.fn((_app: string) => ['Window 1', 'Window 2']);
const activateWindowByTitle = vi.fn(
  (_app: string, _windowTitle: string, _matchPolicy?: string) => true
);
const quitApplication = vi.fn();
const systemNotify = vi.fn();
const clipboardRead = vi.fn(() => 'clipboard text');
const clipboardWrite = vi.fn();
const takeScreenshot = vi.fn((p: string) => p);
const listKnownAppCapabilities = vi.fn(() => [
  {
    application: 'Google Chrome',
    adapter: 'browser_tabs',
    capabilities: ['list_tabs', 'activate_tab_by_title'],
  },
  { application: 'Finder', adapter: 'file_manager', capabilities: ['empty_trash'] },
]);
const macosAutomationBridge = {
  probe: vi.fn(() => ({
    bridge_id: 'macos-automation-bridge',
    platform: 'darwin',
    available: true,
    permissions: {
      automation: 'granted',
      accessibility: 'granted',
      screen_recording: 'unknown',
    },
    known_applications: [],
    sourceAvailability: {
      active_window: true,
      focused_input: true,
      browser_tabs: false,
      screen_frame: false,
    },
    reason: 'screen_recording_permission_unknown',
  })),
  listCapabilities: vi.fn(() => [
    { application: 'Finder', adapter: 'file_manager', capabilities: ['open_path'] },
  ]),
};
const listTerminalTargets = vi.fn(() => [
  {
    application: 'Terminal',
    supported: true,
    preferred: false,
    adapter: 'terminal',
    canInject: true,
    sessionCount: 0,
    sessions: [],
    idleSession: null,
  },
  {
    application: 'iTerm2',
    supported: true,
    preferred: true,
    adapter: 'iterm2',
    canInject: true,
    sessionCount: 1,
    sessions: [{ winId: '1', sessionId: 'abc', type: 'iTerm2' }],
    idleSession: { winId: '1', sessionId: 'abc', type: 'iTerm2' },
  },
]);
const listChromeTabs = vi.fn(() => [
  { index: 1, title: 'Inbox', url: 'https://mail.example' },
  { index: 2, title: 'Docs', url: 'https://docs.example' },
]);
const activateChromeTabByTitle = vi.fn((title: string) => ({ matched: title === 'Docs' }));
const activateChromeTabByUrl = vi.fn((url: string) => ({ matched: url === 'docs.example' }));
const getFrontmostApplicationName = vi.fn(() => '');
const getActiveChromeTab = vi.fn(() => ({ title: 'Docs', url: 'https://docs.example' }));
const closeChromeTabByTitle = vi.fn((title: string) => ({ matched: title === 'Docs' }));
const closeChromeTabByUrl = vi.fn((url: string) => ({ matched: url === 'docs.example' }));
const emptyFinderTrash = vi.fn();
const revealFinderPath = vi.fn();
const openFinderPath = vi.fn();
const createVirtualMediaDeviceControlBridge = vi.fn(() => ({
  bridge_id: 'virtual-media-device-control-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'virtual-media-device-control-bridge',
    platform: 'darwin',
    available: true,
    selection: {
      inventory: {
        audio_inputs: [
          {
            kind: 'audio-input',
            name: 'Built-in Microphone',
            platform: 'darwin',
            source: 'system_profiler',
            available: true,
          },
        ],
        audio_outputs: [
          {
            kind: 'audio-output',
            name: 'Built-in Output',
            platform: 'darwin',
            source: 'system_profiler',
            available: true,
          },
        ],
        cameras: [
          {
            kind: 'camera',
            name: 'FaceTime HD Camera',
            platform: 'darwin',
            source: 'system_profiler',
            available: true,
          },
        ],
        virtual_audio_devices: [],
        virtual_cameras: [],
        notes: [],
      },
      audio: {
        bridge_id: 'virtual-audio-device-bridge',
        devices: { input: 'Built-in Microphone', output: 'Built-in Output' },
        selected_devices: { input: 'Built-in Microphone', output: 'Built-in Output' },
        available: true,
      },
      camera: {
        bridge_id: 'virtual-camera-bridge',
        backend: 'stub',
        available: true,
        selected_camera: 'FaceTime HD Camera',
      },
    },
    supported_actions: [
      { action: 'select', scope: 'audio', runtime_supported: true, host_setup_required: false },
      { action: 'select', scope: 'camera', runtime_supported: true, host_setup_required: false },
      { action: 'select', scope: 'all', runtime_supported: true, host_setup_required: false },
      { action: 'add', scope: 'audio', runtime_supported: false, host_setup_required: true },
      { action: 'add', scope: 'camera', runtime_supported: false, host_setup_required: true },
      { action: 'add', scope: 'all', runtime_supported: false, host_setup_required: true },
      { action: 'remove', scope: 'audio', runtime_supported: false, host_setup_required: true },
      { action: 'remove', scope: 'camera', runtime_supported: false, host_setup_required: true },
      { action: 'remove', scope: 'all', runtime_supported: false, host_setup_required: true },
    ],
  })),
  control: vi.fn(async (request: { action: string; scope?: string }) => ({
    bridge_id: 'virtual-media-device-control-bridge',
    platform: 'darwin',
    action: request.action,
    scope: request.scope || 'all',
    status: request.action === 'select' ? 'succeeded' : 'blocked',
    selection: {
      inventory: {
        audio_inputs: [],
        audio_outputs: [],
        cameras: [],
        virtual_audio_devices: [],
        virtual_cameras: [],
        notes: [],
      },
      audio: {
        bridge_id: 'virtual-audio-device-bridge',
        devices: { input: 'Built-in Microphone', output: 'Built-in Output' },
        selected_devices: { input: 'Built-in Microphone', output: 'Built-in Output' },
        available: true,
      },
      camera: {
        bridge_id: 'virtual-camera-bridge',
        backend: 'stub',
        available: true,
        selected_camera: 'FaceTime HD Camera',
      },
    },
    host_plan: request.action === 'select' ? undefined : { notes: ['host setup required'] },
  })),
}));
const createVirtualDeviceInventoryBridge = vi.fn(() => ({
  bridge_id: 'virtual-device-inventory-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'virtual-device-inventory-bridge',
    platform: 'darwin',
    available: true,
    inventory: {
      audio_inputs: [
        {
          kind: 'audio-input',
          name: 'Built-in Microphone',
          platform: 'darwin',
          source: 'system_profiler',
          available: true,
        },
      ],
      audio_outputs: [
        {
          kind: 'audio-output',
          name: 'Built-in Output',
          platform: 'darwin',
          source: 'system_profiler',
          available: true,
        },
      ],
      cameras: [
        {
          kind: 'camera',
          name: 'FaceTime HD Camera',
          platform: 'darwin',
          source: 'system_profiler',
          available: true,
        },
      ],
      virtual_audio_devices: [],
      virtual_cameras: [],
      notes: [],
    },
  })),
}));
const createVirtualAudioDeviceBridge = vi.fn(() => ({
  bridge_id: 'virtual-audio-device-bridge',
  probe: vi.fn(async () => ({
    bus_id: 'stub',
    available: true,
    devices: { input: 'Built-in Microphone', output: 'Built-in Output' },
    bridge_id: 'virtual-audio-device-bridge',
    platform: 'darwin',
    selected_devices: { input: 'Built-in Microphone', output: 'Built-in Output' },
  })),
}));
const createVirtualCameraBridge = vi.fn(() => ({
  bridge_id: 'virtual-camera-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'virtual-camera-bridge',
    platform: 'darwin',
    backend: 'stub',
    available: true,
    selected_camera: 'FaceTime HD Camera',
    inventory: {
      audio_inputs: [],
      audio_outputs: [],
      cameras: [
        {
          kind: 'camera',
          name: 'FaceTime HD Camera',
          platform: 'darwin',
          source: 'system_profiler',
          available: true,
        },
      ],
      virtual_audio_devices: [],
      virtual_cameras: [],
      notes: [],
    },
  })),
  pipeTo: vi.fn(async (bus: any, input?: any) => {
    await bus.writeFrames(
      (async function* () {
        const frameCount = Math.max(1, Number(input?.max_frames || 2));
        for (let index = 0; index < frameCount; index += 1) {
          yield {
            format: { mime_type: 'image/jpeg' as const, width: 640, height: 480 },
            payload: new Uint8Array([index + 1, index + 2, index + 3]),
            ts_ms: index * 33,
          };
        }
      })()
    );
  }),
  capturePhoto: vi.fn(async (input?: { save_path?: string; camera_intent?: string }) => ({
    bridge_id: 'virtual-camera-bridge',
    platform: 'darwin',
    backend: 'stub',
    save_path: input?.save_path || '/tmp/photo.jpg',
    selected_camera: 'FaceTime HD Camera',
    camera_intent: input?.camera_intent || 'reference',
  })),
  captureStream: vi.fn(async function* (input?: { max_frames?: number }) {
    const frameCount = Math.max(1, Number(input?.max_frames || 2));
    for (let index = 0; index < frameCount; index += 1) {
      yield {
        format: { mime_type: 'image/jpeg' as const, width: 640, height: 480 },
        payload: new Uint8Array([index + 1, index + 2, index + 3]),
        ts_ms: index * 250,
      };
    }
  }),
}));
const createVirtualCameraInjectionBridge = vi.fn(() => ({
  bridge_id: 'virtual-camera-injection-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'virtual-camera-injection-bridge',
    platform: 'darwin',
    backend: 'stub',
    available: true,
    selected_camera: 'FaceTime HD Camera',
    host_plan: {
      notes: ['replay-only backend active'],
      camera: ['Install or enable a virtual camera sink'],
    },
  })),
  injectFromMp4: vi.fn(async (inputPath: string) => ({
    bridge_id: 'virtual-camera-injection-bridge',
    platform: 'darwin',
    backend: 'stub',
    mode: 'replay',
    status: 'succeeded',
    source_path: inputPath,
    output_path: inputPath,
    selected_camera: 'FaceTime HD Camera',
    injected_frame_count: 2,
  })),
  injectFrames: vi.fn(async () => ({
    bridge_id: 'virtual-camera-injection-bridge',
    platform: 'darwin',
    backend: 'stub',
    mode: 'replay',
    status: 'succeeded',
  })),
  injectBus: vi.fn(async () => ({
    bridge_id: 'virtual-camera-injection-bridge',
    platform: 'darwin',
    backend: 'stub',
    mode: 'replay',
    status: 'succeeded',
  })),
}));
const createScreenCaptureBridge = vi.fn(() => ({
  bridge_id: 'screen-capture-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'screen-capture-bridge',
    platform: 'darwin',
    backend: 'stub',
    available: true,
  })),
  captureScreenshot: vi.fn(async (input?: any) => ({
    bridge_id: 'screen-capture-bridge',
    platform: 'darwin',
    backend: 'stub',
    save_path: input?.save_path || '/tmp/screen.png',
    display_index: input?.display_index,
    capture_mode: input?.capture_mode || 'screen',
    subject_hint: input?.subject_hint,
  })),
  captureStream: vi.fn(async function* (input?: { max_frames?: number }) {
    const frameCount = Math.max(1, Number(input?.max_frames || 2));
    for (let index = 0; index < frameCount; index += 1) {
      yield {
        format: { mime_type: 'image/png' as const, width: 1920, height: 1080 },
        payload: new Uint8Array([index + 10, index + 11, index + 12]),
        ts_ms: index * 250,
      };
    }
  }),
  pipeTo: vi.fn(async (bus: any, input?: any) => {
    await bus.writeFrames(
      (async function* () {
        const frameCount = Math.max(1, Number(input?.max_frames || 2));
        for (let index = 0; index < frameCount; index += 1) {
          yield {
            format: { mime_type: 'image/png' as const, width: 1920, height: 1080 },
            payload: new Uint8Array([index + 10, index + 11, index + 12]),
            ts_ms: index * 250,
          };
        }
      })()
    );
  }),
}));
const createScreenRecordingBridge = vi.fn(() => ({
  bridge_id: 'screen-recording-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'screen-recording-bridge',
    available: true,
    platform: 'darwin',
    capture_bridge: {
      bridge_id: 'screen-capture-bridge',
      platform: 'darwin',
      backend: 'stub',
      available: true,
    },
  })),
  recordToMp4: vi.fn(async (outputPath: string, input?: any) => ({
    output_path: outputPath,
    frame_count: Math.max(1, Number(input?.max_frames || 2)),
    fps: input?.fps ?? 30,
    format: { mime_type: 'image/png' as const, width: 1920, height: 1080 },
  })),
}));
const createScreenDisplayInventoryBridge = vi.fn(() => ({
  bridge_id: 'screen-display-inventory-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'screen-display-inventory-bridge',
    platform: 'darwin',
    available: true,
    inventory: {
      displays: [
        {
          index: 0,
          name: 'Built-in Retina Display',
          platform: 'darwin',
          source: 'system_profiler',
          available: true,
          primary: true,
          width: 3456,
          height: 2234,
        },
        {
          index: 1,
          name: 'DELL U2720Q',
          platform: 'darwin',
          source: 'system_profiler',
          available: true,
          primary: false,
          width: 3840,
          height: 2160,
        },
      ],
      notes: [],
    },
  })),
}));
const listToolRuntimeInventory = vi.fn(() => ({
  version: '1.0.0',
  platform: 'darwin',
  requested_mode: 'trial',
  default_tool_id: 'mflux',
  items: [
    {
      tool: {
        tool_id: 'mflux',
        display_name: 'mflux Local FLUX Image Generator',
        ecosystem: 'python',
      },
      state: null,
      requested_mode: 'trial',
      lifecycle_stage: 'trial',
      selected_action: 'run_trial',
      selected_backend: {
        kind: 'uvx',
        command: 'uvx',
        args: ['--from', 'mflux', 'mflux-generate'],
      },
      trial_backend: { kind: 'uvx', command: 'uvx', args: ['--from', 'mflux', 'mflux-generate'] },
      install_backend: { kind: 'uv', command: 'uv', args: ['tool', 'install', 'mflux'] },
      installed_backend: { kind: 'uv', command: 'uv', args: ['tool', 'run', 'mflux-generate'] },
      installed: false,
      requires_install: false,
      managed_env_path: '/tmp/kyberion/active/shared/runtime/tool-runtimes/mflux',
      state_path: '/tmp/kyberion/active/shared/runtime/tool-runtimes/mflux/state.json',
      available_commands: ['uvx', 'uv'],
      reason: 'using trial backend for mflux',
    },
  ],
}));
const listServiceRuntimeInventory = vi.fn(() => ({
  version: '1.0.0',
  platform: 'darwin',
  requested_mode: 'trial',
  default_service_id: 'comfyui',
  items: [
    {
      service: {
        service_id: 'comfyui',
        display_name: 'ComfyUI Local Service Runtime',
        kind: 'local_service',
      },
      state: null,
      requested_mode: 'trial',
      lifecycle_stage: 'trial',
      selected_action: 'probe',
      selected_probe: { kind: 'http', method: 'GET', path: 'system_stats' },
      selected_plan: {
        kind: 'service_preset',
        preset_path: 'knowledge/product/orchestration/service-presets/comfyui.json',
      },
      available: true,
      installed: true,
      requires_install: false,
      managed_service_path: '/tmp/kyberion/active/shared/runtime/service-runtimes/comfyui',
      state_path: '/tmp/kyberion/active/shared/runtime/service-runtimes/comfyui/state.json',
      base_url: 'http://127.0.0.1:8188',
      probe_url: 'http://127.0.0.1:8188/system_stats',
      reason: 'probe_succeeded',
    },
  ],
}));
const writeVideoFrameBusToMp4 = vi.fn(async (bus: any, outputPath: string) => {
  const frames: any[] = [];
  for await (const frame of bus.frameStream()) {
    frames.push(frame);
  }
  return {
    output_path: outputPath,
    frame_count: frames.length,
    fps: 30,
    format: { mime_type: 'image/jpeg', width: 640, height: 480 },
  };
});
const writeVideoFramesToMp4 = vi.fn(async (outputPath: string, frames: AsyncIterable<unknown>) => {
  const collected: unknown[] = [];
  for await (const frame of frames) {
    collected.push(frame);
  }
  return {
    output_path: outputPath,
    frame_count: collected.length,
    fps: 30,
    format: { mime_type: 'image/jpeg', width: 640, height: 480 },
  };
});
const pipeMp4ToVideoFrameBus = vi.fn(async (_inputPath: string, bus: any) => {
  await bus.writeFrames(
    (async function* () {
      yield {
        format: { mime_type: 'image/jpeg' as const, width: 640, height: 480 },
        payload: new Uint8Array([9, 8, 7]),
        ts_ms: 0,
      };
      yield {
        format: { mime_type: 'image/jpeg' as const, width: 640, height: 480 },
        payload: new Uint8Array([6, 5, 4]),
        ts_ms: 33,
      };
    })()
  );
});
const StubVideoFrameBus = vi.fn(function StubVideoFrameBus(this: any) {
  const queue: Array<any> = [];
  let closed = false;
  let resolver: ((frame: any | null) => void) | null = null;
  this.bus_id = 'stub';
  this.probe = vi.fn(async () => ({
    bus_id: 'stub',
    available: true,
    buffered_frames: queue.length,
  }));
  this.frameStream = vi.fn(async function* () {
    while (!closed || queue.length > 0) {
      if (queue.length > 0) {
        yield queue.shift();
        continue;
      }
      if (closed) return;
      const frame = await new Promise<any | null>((resolve) => {
        resolver = resolve;
      });
      if (frame === null) return;
      yield frame;
    }
  });
  this.writeFrames = vi.fn(async (stream: AsyncIterable<any>) => {
    for await (const frame of stream) {
      if (resolver) {
        const resolve = resolver;
        resolver = null;
        resolve(frame);
      } else {
        queue.push(frame);
      }
    }
  });
  this.close = vi.fn(async () => {
    closed = true;
    if (resolver) {
      const resolve = resolver;
      resolver = null;
      resolve(null);
    }
  });
});
const createVirtualAudioOutputPlaybackBridge = vi.fn(() => ({
  bridge_id: 'virtual-audio-output-playback-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'virtual-audio-output-playback-bridge',
    platform: 'darwin',
    available: true,
    outputs: ['Built-in Output', 'HDMI'],
  })),
  playOnOutputs: vi.fn(async (targets?: string[]) => ({
    bridge_id: 'virtual-audio-output-playback-bridge',
    platform: 'darwin',
    outputs: (targets && targets.length > 0 ? targets : ['Built-in Output', 'HDMI']).map(
      (device_name) => ({
        device_name,
        status: 'played',
        tone_path: '/tmp/kyberion-tone.wav',
        selected_backend: 'swift-output-switch' as const,
      })
    ),
  })),
}));
const createVirtualAudioInputRecordingBridge = vi.fn(() => ({
  bridge_id: 'virtual-audio-input-recording-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'virtual-audio-input-recording-bridge',
    platform: 'darwin',
    available: true,
    inputs: ['Built-in Microphone', 'External Mic'],
  })),
  recordOnInputs: vi.fn(async (targets?: string[]) => ({
    bridge_id: 'virtual-audio-input-recording-bridge',
    platform: 'darwin',
    recordings: (targets && targets.length > 0
      ? targets
      : ['Built-in Microphone', 'External Mic']
    ).map((device_name) => ({
      device_name,
      status: 'recorded',
      recorded_path: `/tmp/${device_name.replace(/\s+/g, '_').toLowerCase()}.wav`,
      selected_backend: 'ffmpeg-avfoundation' as const,
    })),
  })),
}));
const createVirtualInputDeviceInventoryBridge = vi.fn(() => ({
  bridge_id: 'virtual-input-device-inventory-bridge',
  probe: vi.fn(async () => ({
    bridge_id: 'virtual-input-device-inventory-bridge',
    platform: 'darwin',
    available: true,
    inventory: {
      keyboards: [
        {
          kind: 'keyboard',
          name: 'MINILA-R Convertible',
          platform: 'darwin',
          source: 'hidutil',
          available: true,
        },
      ],
      mice: [
        {
          kind: 'mouse',
          name: 'ERGO M575SP',
          platform: 'darwin',
          source: 'hidutil',
          available: true,
        },
      ],
      pointing_devices: [],
      virtual_input_devices: [],
      notes: [],
    },
  })),
}));
const emitComputerSurfacePatch = vi.fn();
const createApprovalRequest = vi.fn(() => ({ id: 'approval-123', status: 'pending' }));
const loadApprovalRequest = vi.fn(() => null);
const classifyError = vi.fn(() => ({ category: 'timeout' }));
const reconcileConfigFallbacks = vi.fn(() => ({ status: 'ok' }));
const reconcileUnclassifiedErrors = vi.fn(() => ({ status: 'ok' }));
const reconcileUnhandledIntents = vi.fn(() => ({ status: 'ok' }));
const collectAuditVerifyReport = vi.fn(() => ({ ok: true }));
const runMemoryPromotionQueueSummary = vi.fn(() => ({ status: 'ok' }));
const runTaskModelRoutingSummary = vi.fn(() => ({ status: 'ok' }));
const retry = vi.fn(async (fn: any) => fn());
const resolveDesktopLaunchAdapter = vi.fn(() => ({
  open: (target: string, cwd?: string) =>
    safeExec(
      process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open',
      process.platform === 'win32' ? ['/c', 'start', '', target] : [target],
      { cwd }
    ),
}));
const pathResolver = {
  rootDir: vi.fn(() => process.cwd()),
  rootResolve: vi.fn((p: string) =>
    String(p).includes('report.html') || String(p).includes('canonical-recording.mp4')
      ? `${process.cwd()}/${String(p).replace(/^\/+/, '')}`
      : `/tmp/kyberion/${String(p).replace(/^\/+/, '')}`
  ),
  shared: vi.fn((p = '') => `/tmp/kyberion/active/shared/${String(p).replace(/^\/+/, '')}`),
  sharedTmp: vi.fn((p = '') => `/tmp/kyberion/active/shared/tmp/${String(p).replace(/^\/+/, '')}`),
  knowledge: vi.fn((p = '') =>
    String(p).includes('schemas/')
      ? `${process.cwd()}/knowledge/${String(p).replace(/^\/+/, '')}`
      : `/tmp/kyberion/knowledge/${String(p).replace(/^\/+/, '')}`
  ),
  active: vi.fn((p = '') => `/tmp/kyberion/active/${String(p).replace(/^\/+/, '')}`),
  vault: vi.fn((p = '') => `/tmp/kyberion/.vault/${String(p).replace(/^\/+/, '')}`),
  resolve: vi.fn((p = '') =>
    String(p).startsWith('/') ? String(p) : `/tmp/kyberion/${String(p)}`
  ),
  toRepoRelative: vi.fn((p = '') =>
    String(p).startsWith('/tmp/kyberion/') ? String(p).slice('/tmp/kyberion/'.length) : String(p)
  ),
  normalizeStoredPath: vi.fn((p = '') =>
    String(p).startsWith('/tmp/kyberion/')
      ? { path: String(p).slice('/tmp/kyberion/'.length), foreign: false }
      : String(p).startsWith('/')
        ? { path: String(p), foreign: true }
        : { path: String(p), foreign: false }
  ),
};

const testLogger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() };
const testCore = {
  logger: testLogger,
  runOpPreflight,
  safeExec,
  safeReadFile,
  safeWriteFile,
  safeMkdir,
  safeExistsSync,
  safeStat,
  closeChromeTabByUrl,
  closeChromeTabByTitle,
  loadApprovalRequest,
  emptyFinderTrash,
  createApprovalRequest,
  revealFinderPath,
  openFinderPath,
  clickAt,
  resolveActiveProfileRoot,
};

// Contract-faithful mini engine for the fake core (AR-01): sequential
// steps, safety budgets, per-step try/catch with break-on-failure, control
// handler receiving runSteps.
const executeAdfSteps = async (
  steps: any[],
  initialCtx: any,
  options: any,
  handlers: any
): Promise<any> => {
  const state = { stepCount: 0, startTime: Date.now() };
  const run = async (nested: any[], seedCtx: any): Promise<any> => {
    let ctx = { ...seedCtx };
    const results: any[] = [];
    const resolve = (value: any) => resolveVars(value, ctx);
    for (const step of nested) {
      state.stepCount += 1;
      if (state.stepCount > (options.maxSteps ?? 1000)) {
        throw new Error(
          `[SAFETY_LIMIT] Exceeded maximum pipeline steps (${options.maxSteps ?? 1000})`
        );
      }
      if (Date.now() - state.startTime > (options.timeoutMs ?? 60000)) {
        throw new Error(
          `[SAFETY_LIMIT] Pipeline execution timed out (${options.timeoutMs ?? 60000}ms)`
        );
      }
      try {
        if (step.type === 'control') {
          ctx = await handlers.control(step.op, step.params, ctx, run, resolve);
        } else if (step.type === 'capture') {
          ctx = await handlers.capture(step.op, step.params, ctx, resolve);
        } else if (step.type === 'transform') {
          ctx = await handlers.transform(step.op, step.params, ctx, resolve);
        } else if (step.type === 'apply') {
          const next = await handlers.apply(step.op, step.params, ctx, resolve);
          if (next !== undefined) ctx = next;
        } else {
          throw new Error(`Unknown step type: ${step.type}`);
        }
        results.push({ op: step.op, status: 'success' });
      } catch (err: any) {
        results.push({ op: step.op, status: 'failed', error: err?.message ?? String(err) });
        break;
      }
    }
    return {
      status: derivePipelineStatus(results),
      results,
      context: ctx,
      total_steps: state.stepCount,
    };
  };
  return run(steps, initialCtx);
};

vi.mock('@agent/core', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core')),
  logger: testLogger,
  safeReadFile,
  loadJson,
  safeWriteFile,
  safeMkdir,
  safeExistsSync,
  safeStat,
  resolveActiveProfileRoot,
  assertExecutionBounds,
  withinLoopBounds,
  DEFAULT_MAX_PIPELINE_STEPS,
  DEFAULT_PIPELINE_TIMEOUT_MS,
  DEFAULT_MAX_LOOP_ITERATIONS,
  derivePipelineStatus,
  executeAdfSteps,
  ensureDefaultOpPreflight,
  runOpPreflight,
  resolveVars,
  evaluateCondition,
  getPathValue,
  resolveWriteArtifactSpec,
  getOpInputContract,
  validateOpInput,
  listOpInputContracts,
  suggestClosestStrings,
  buildUnknownActuatorOpError,
  safeExec,
  classifyError,
  buildGovernedRetryOptions: vi.fn(({ defaults, override }: any) => ({
    ...defaults,
    ...(override || {}),
    shouldRetry: vi.fn(() => true),
  })),
  retry,
  resolveDesktopLaunchAdapter,
  emitComputerSurfacePatch,
  activateApplication,
  launchApplication,
  setWindowState,
  performMouseOperation,
  detectFocusedInput,
  keystrokeText,
  pasteText,
  pressKey,
  pressKeyChord,
  pressKeyCode,
  toggleDictation,
  clickAt,
  rightClickAt,
  moveMouse,
  listKnownAppCapabilities,
  macosAutomationBridge,
  listTerminalTargets,
  listChromeTabs,
  activateChromeTabByTitle,
  activateChromeTabByUrl,
  closeChromeTabByTitle,
  closeChromeTabByUrl,
  emptyFinderTrash,
  revealFinderPath,
  openFinderPath,
  createVirtualMediaDeviceControlBridge,
  createVirtualAudioOutputPlaybackBridge,
  createVirtualAudioInputRecordingBridge,
  createVirtualDeviceInventoryBridge,
  createVirtualAudioDeviceBridge,
  createVirtualCameraBridge,
  createVirtualCameraInjectionBridge,
  createScreenCaptureBridge,
  createScreenRecordingBridge,
  redactScreenVideoFrame: vi.fn(async (frame: any) => frame),
  redactScreenCaptureFile: vi.fn(async (_input: string, _output: string) => undefined),
  createScreenDisplayInventoryBridge,
  listToolRuntimeInventory,
  listServiceRuntimeInventory,
  writeVideoFrameBusToMp4,
  writeVideoFramesToMp4,
  pipeMp4ToVideoFrameBus,
  StubVideoFrameBus,
  createVirtualInputDeviceInventoryBridge,
  createApprovalRequest,
  loadApprovalRequest,
  pathResolver,
}));

vi.mock('@agent/core/foundation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/foundation')>();
  return {
    ...actual,
    readJson: loadJson,
  };
});

vi.mock('@agent/core/secret/sealed-material', () => ({
  withSealedMaterial,
  loadSealedMaterialPublic: vi.fn(() => null),
}));
vi.mock('@agent/core/virtual/os-automation', () => ({
  launchApplication,
  activateApplication,
  setWindowState,
  performMouseOperation,
  detectFocusedInput,
  keystrokeText,
  pasteText,
  pressKey,
  pressKeyChord,
  pressKeyCode,
  toggleDictation,
  clickAt,
  rightClickAt,
  moveMouse,
  scrollAt,
  dragFrom,
  runAppleScript,
  getScreenSize,
  getWindowList,
  activateWindowByTitle,
  quitApplication,
  systemNotify,
  clipboardRead,
  clipboardWrite,
  takeScreenshot,
  listKnownAppCapabilities,
  listTerminalTargets,
  listChromeTabs,
  getFrontmostApplicationName,
  getActiveChromeTab,
  activateChromeTabByTitle,
  activateChromeTabByUrl,
  closeChromeTabByTitle,
  closeChromeTabByUrl,
  emptyFinderTrash,
  revealFinderPath,
  openFinderPath,
}));

vi.mock('@agent/core/governance', () => ({
  createApprovalRequest,
  loadApprovalRequest,
}));

// Separation of duties is covered by approval-separation-of-duties.test.ts.
vi.mock('@agent/core/governance/approval-store', () => ({
  approvalUsabilityRefusal: vi.fn(() => undefined),
}));

vi.mock('@agent/core/fs-utils', () => ({
  getAllFiles: vi.fn(() => []),
}));

vi.mock('@agent/core/secure-io', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/secure-io')),
  assertSafeRepositoryPath,
  safeReadFile,
  loadJson,
  safeWriteFile,
  safeMkdir,
  safeExistsSync,
  safeExec,
  safeStat,
}));

vi.mock('@agent/core/core', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/core')),
  logger: testLogger,
}));
vi.mock('@agent/core/path-resolver', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/path-resolver')),
  pathResolver,
}));
vi.mock('@agent/core/pipeline/adf-engine', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/pipeline/adf-engine')),
  executeAdfSteps,
}));
vi.mock('@agent/core/pipeline/op-preflight-defaults', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/pipeline/op-preflight-defaults')),
  ensureDefaultOpPreflight,
}));
vi.mock('@agent/core/pipeline/op-preflight', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/pipeline/op-preflight')),
  runOpPreflight,
}));
vi.mock('@agent/core/pipeline/op-input-contracts', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/pipeline/op-input-contracts')),
  getOpInputContract,
  validateOpInput,
}));
vi.mock('@agent/core/virtual/desktop-launch-adapter', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/virtual/desktop-launch-adapter')),
  resolveDesktopLaunchAdapter,
}));
vi.mock('@agent/core/pipeline/logic-utils', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/pipeline/logic-utils')),
  resolveVars,
  evaluateCondition,
  getPathValue,
}));
vi.mock('@agent/core/async-utils', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/async-utils')),
  retry,
}));
vi.mock('@agent/core/recovery-policy', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/recovery-policy')),
  createGovernedRetryOptionsBuilder: vi.fn(() => vi.fn(() => ({}))),
}));
vi.mock('@agent/core/contracts/execution-bounds', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/contracts/execution-bounds')),
  withinLoopBounds,
  DEFAULT_MAX_PIPELINE_STEPS,
  DEFAULT_PIPELINE_TIMEOUT_MS,
  DEFAULT_MAX_LOOP_ITERATIONS,
  assertExecutionBounds,
}));
vi.mock('@agent/core/profile-root', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/profile-root')),
  resolveActiveProfileRoot,
}));
vi.mock('@agent/core/actuator/actuator-op-registry', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/actuator/actuator-op-registry')),
  buildUnknownActuatorOpError,
}));
vi.mock('@agent/core/virtual/virtual-media-device-control-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/virtual/virtual-media-device-control-bridge'
  )),
  createVirtualMediaDeviceControlBridge,
}));
vi.mock('@agent/core/virtual/virtual-device-inventory-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/virtual/virtual-device-inventory-bridge'
  )),
  createVirtualDeviceInventoryBridge,
}));
vi.mock('@agent/core/virtual/virtual-audio-output-playback-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/virtual/virtual-audio-output-playback-bridge'
  )),
  createVirtualAudioOutputPlaybackBridge,
}));
vi.mock('@agent/core/virtual/virtual-audio-input-recording-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/virtual/virtual-audio-input-recording-bridge'
  )),
  createVirtualAudioInputRecordingBridge,
}));
vi.mock('@agent/core/virtual/virtual-input-device-inventory-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/virtual/virtual-input-device-inventory-bridge'
  )),
  createVirtualInputDeviceInventoryBridge,
}));
vi.mock('@agent/core/virtual/virtual-camera-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/virtual/virtual-camera-bridge')),
  createVirtualCameraBridge,
}));
vi.mock('@agent/core/virtual/virtual-camera-injection-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/virtual/virtual-camera-injection-bridge'
  )),
  createVirtualCameraInjectionBridge,
}));
vi.mock('@agent/core/virtual/screen-capture-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/virtual/screen-capture-bridge')),
  createScreenCaptureBridge,
}));
vi.mock('@agent/core/virtual/screen-recording-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/virtual/screen-recording-bridge'
  )),
  createScreenRecordingBridge,
}));
vi.mock('@agent/core/virtual/screen-frame-redaction', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/virtual/screen-frame-redaction')),
  redactScreenVideoFrame: vi.fn(async (frame: any) => frame),
  redactScreenCaptureFile: vi.fn(async (_input: string, _output: string) => undefined),
}));
vi.mock('@agent/core/virtual/screen-display-inventory-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/virtual/screen-display-inventory-bridge'
  )),
  createScreenDisplayInventoryBridge,
}));
vi.mock('@agent/core/tool/tool-runtime-registry', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/tool/tool-runtime-registry')),
  listToolRuntimeInventory,
}));
vi.mock('@agent/core/service/service-runtime-registry', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@agent/core/service/service-runtime-registry'
  )),
  listServiceRuntimeInventory,
}));
vi.mock('@agent/core/reconcile-ops', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/reconcile-ops')),
  reconcileConfigFallbacks,
  reconcileUnclassifiedErrors,
  reconcileUnhandledIntents,
}));
vi.mock('@agent/core/report-ops', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/report-ops')),
  collectAuditVerifyReport,
  runMemoryPromotionQueueSummary,
  runTaskModelRoutingSummary,
}));
vi.mock('@agent/core/video/video-frame-bus', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/video/video-frame-bus')),
  StubVideoFrameBus,
}));
vi.mock('@agent/core/video/video-frame-archive', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/video/video-frame-archive')),
  writeVideoFrameBusToMp4,
  writeVideoFramesToMp4,
  pipeMp4ToVideoFrameBus,
}));
vi.mock('@agent/core/ledger', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/ledger')),
  ledger: {
    verifyIntegrity: vi.fn(() => true),
    verifyAllLedgerIntegrity: vi.fn(() => ({ ok: true, ledgers: [], withheld: 0 })),
  },
}));
vi.mock('@agent/core/project/project-registry', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/project/project-registry')),
  listProjectRecords: vi.fn(() => []),
}));
vi.mock('@agent/core/platform', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/platform')),
  platform: { listRunningApps: vi.fn(async () => []) },
}));
vi.mock('@agent/shared-voice/voice-synth', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/shared-voice/voice-synth')),
  say: vi.fn(async () => undefined),
}));
vi.mock('@agent/core/macos-automation-bridge', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@agent/core/macos-automation-bridge')),
  macosAutomationBridge,
}));

vi.mock('@agent/shared-vision', () => ({
  consultVision: vi.fn(async () => ({ decision: 'ok' })),
}));

const originalPlatform = process.platform;

function mockDarwinPlatform() {
  Object.defineProperty(process, 'platform', {
    value: 'darwin',
    configurable: true,
  });
}

function restorePlatform() {
  Object.defineProperty(process, 'platform', {
    value: originalPlatform,
    configurable: true,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  safeExec.mockImplementation(() => '');
  safeReadFile.mockImplementation(() => '{}');
  safeWriteFile.mockImplementation(() => {});
  safeMkdir.mockImplementation(() => {});
  safeExistsSync.mockImplementation(() => false);
  safeStat.mockImplementation(() => ({ isDirectory: () => false }));
  resolveActiveProfileRoot.mockImplementation(() => '/tmp/active-profile');
  derivePipelineStatus.mockImplementation((results: Array<{ status: string }>) =>
    results.every((r) => r.status === 'success') ? 'succeeded' : 'failed'
  );
  resolveVars.mockImplementation((value: any, ctx: Record<string, any>) => {
    if (typeof value !== 'string') {
      return value;
    }
    return value.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_, key: string) => {
      const trimmed = key.trim();
      return trimmed in ctx ? String(ctx[trimmed]) : '';
    });
  });
  evaluateCondition.mockImplementation(() => false);
  getPathValue.mockImplementation((data: any, path: string) =>
    path.split('.').reduce((acc, key) => acc?.[key], data)
  );
  resolveWriteArtifactSpec.mockImplementation(
    (params: any, ctx: any, resolve: (value: any) => any) => ({
      path: String(resolve(params.path || params.output_path || 'active/shared/tmp/output.txt')),
      content: params.content ?? params.data ?? resolve(params.from ? `{{${params.from}}}` : ''),
    })
  );
  const { installFocusTargetStoreTestIo } = await import('../tests/system-focus-io.js');
  await installFocusTargetStoreTestIo({ loadJson, safeReadFile, safeWriteFile, safeExistsSync });
  restorePlatform();
});

describe('system-actuator reconcile admission', () => {
  it('blocks direct reconcile before reading the strategy when preflight denies it', async () => {
    const preflight = await import('@agent/core/pipeline/op-preflight');
    const secureIo = await import('@agent/core/secure-io');
    vi.mocked(preflight.runOpPreflight).mockResolvedValueOnce({
      decision: 'block',
      reason: 'test system admission denial',
      terminate: true,
      input: {},
      listener_ids: ['test'],
      guard_ids: [],
    });

    const { handleAction } = await import('./index');
    vi.mocked(secureIo.safeReadFile).mockClear();
    await expect(
      handleAction({
        action: 'reconcile',
        strategy_path: 'knowledge/product/governance/system-strategy.json',
      })
    ).rejects.toThrow('[OP_PREFLIGHT_BLOCK] test system admission denial');
    expect(secureIo.safeReadFile).not.toHaveBeenCalled();
    expect(
      (await import('@agent/core/pipeline/op-preflight-defaults')).ensureDefaultOpPreflight
    ).toHaveBeenCalled();
  });

  it('blocks computer interaction before invoking OS automation when preflight denies it', async () => {
    const core = testCore;
    vi.mocked(core.runOpPreflight).mockResolvedValueOnce({
      decision: 'block',
      reason: 'test computer interaction denial',
      terminate: true,
      input: {},
      listener_ids: ['test'],
      guard_ids: [],
    });

    const { handleAction } = await import('./index');
    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        action: { type: 'left_click', coordinate: { x: 10, y: 20 } },
      })
    ).rejects.toThrow('[OP_PREFLIGHT_BLOCK] test computer interaction denial');
    expect(performMouseOperation).not.toHaveBeenCalled();
  });

  it('rejects a malformed persisted reconcile strategy before executing a step', async () => {
    const secureIo = await import('@agent/core/secure-io');
    vi.mocked(secureIo.safeExistsSync).mockReturnValue(true);
    vi.spyOn(secureIo, 'safeLstat').mockReturnValue({ isFile: () => true } as never);
    vi.mocked(secureIo.safeReadFile).mockReturnValue(
      JSON.stringify({ strategies: [{ pipeline: [{ type: 'apply', op: 'log', params: [] }] }] })
    );

    const { handleAction } = await import('./index');
    await expect(
      handleAction({
        action: 'reconcile',
        strategy_path: 'libs/actuators/system-actuator/manifest.json',
      })
    ).rejects.toThrow('system strategy.strategies[0].pipeline[0].params must be a JSON object');
    expect(testCore.safeExec).not.toHaveBeenCalled();
  });
});

describe('system-actuator computer_interaction adapter', () => {
  it('detects the currently focused input element', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExec).mockReturnValueOnce(
      'Codex\nCurrent Chat\nAXTextArea\nChat Input\ntrue'
    );

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'detect_focused_input',
      },
    } as any);

    expect(result.context.focused_input).toEqual({
      application: 'Codex',
      windowTitle: 'Current Chat',
      role: 'AXTextArea',
      description: 'Chat Input',
      editable: true,
    });
  });

  it('remembers the currently focused target', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExec).mockReturnValueOnce(
      'Codex\nCurrent Chat\nAXTextArea\nChat Input\ntrue'
    );

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'remember_focused_target',
        focus_target_id: 'chat-main',
      },
    } as any);

    expect(result.context.focus_target_id).toBe('chat-main');
    expect(core.safeWriteFile).toHaveBeenCalledWith(
      expect.stringMatching(
        /[/\\]active[/\\]shared[/\\]runtime[/\\]computer[/\\]focused-targets\.json$/
      ),
      expect.stringContaining('"chat-main"')
    );
  });

  it('fails typing when focused element is not editable', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExec).mockReturnValueOnce(
      'Codex\nCurrent Chat\nAXTextArea\nChat Input\nfalse'
    );

    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        action: {
          type: 'type_into_focused_input',
          text: 'hello',
        },
      } as any)
    ).rejects.toThrow('Focused element is not editable');
  });

  it('persists pipeline context to rootDir-based context_path', async () => {
    const { handleAction } = await import('./index');
    const core = await import('@agent/core/secure-io');
    vi.mocked(core.safeExistsSync).mockReturnValue(true);
    vi.spyOn(core, 'safeLstat').mockReturnValue({ isFile: () => true } as never);
    vi.mocked(core.safeReadFile).mockImplementation((filePath: string) =>
      String(filePath).replaceAll('\\', '/').includes('active/shared/tmp/input.json')
        ? '{"a":1}'
        : '{}'
    );

    const result = await handleAction({
      action: 'pipeline',
      context: {
        context_path: 'active/shared/tmp/system-context.json',
      },
      steps: [
        {
          type: 'capture',
          op: 'read_json',
          params: {
            path: 'active/shared/tmp/input.json',
            export_as: 'parsed',
          },
        },
      ],
    } as any);

    expect(result.status).toBe('succeeded');
    expect(result.context.parsed.a).toBe(1);
    expect(core.safeWriteFile).toHaveBeenCalledWith(
      expect.stringMatching(/[/\\]active[/\\]shared[/\\]tmp[/\\]system-context\.json$/),
      expect.stringContaining('"parsed"')
    );
  });

  it('activates an application before keyboard input when target.application is present', async () => {
    mockDarwinPlatform();
    const { handleAction } = await import('./index');
    const core = testCore;

    await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      target: {
        executor: 'system',
        application: 'Safari',
      },
      action: {
        type: 'type',
        text: 'hello',
      },
    } as any);

    expect(core.safeExec).toHaveBeenCalledWith('osascript', [
      '-e',
      'tell application "Safari" to activate',
    ]);

    restorePlatform();
  });

  it('supports explicit activate_application actions', async () => {
    mockDarwinPlatform();
    const { handleAction } = await import('./index');
    const core = testCore;

    await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'activate_application',
        application: 'Finder',
      },
    } as any);

    expect(core.safeExec).toHaveBeenCalledWith('osascript', [
      '-e',
      'tell application "Finder" to activate',
    ]);

    restorePlatform();
  });

  it('submits the focused input with enter', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExec).mockReturnValueOnce(
      'Codex\nCurrent Chat\nAXTextArea\nChat Input\ntrue'
    );

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'submit_focused_input',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.safeExec).toHaveBeenCalledWith('osascript', [
      '-e',
      'tell application "System Events" to key code 36',
    ]);
  });

  it('uses paste strategy for focused input typing by default', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExec).mockReturnValueOnce(
      'Codex\nCurrent Chat\nAXTextArea\nChat Input\ntrue'
    );

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'type_into_focused_input',
        text: 'こんにちは',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.safeExec).toHaveBeenCalledWith(
      'osascript',
      expect.arrayContaining(['-e', expect.stringContaining('keystroke "v" using command down')])
    );
  });

  it('types a sealed handle via keystroke without echoing the value (DESK-03)', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExec).mockReturnValueOnce(
      'LoginWindow\nSign in\nAXSecureTextField\nPassword\ntrue'
    );
    const handle = 'SMAT-11111111-1111-1111-1111-111111111111';

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: { type: 'type_into_focused_input', sealed_handle: handle },
    } as unknown as SystemActionInput);

    expect(result.status).toBe('succeeded');
    expect(withSealedMaterial).toHaveBeenCalledWith(
      handle,
      { target: 'desktop:LoginWindow' },
      expect.any(Function)
    );
    expect(keystrokeText).toHaveBeenCalledWith('s3cret-value');
    expect(pasteText).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('s3cret-value');
    expect(result.context.sealed_fill).toMatchObject({
      handle_id: handle,
      target: 'desktop:LoginWindow',
      input_strategy: 'keystroke',
    });
  });

  it('refuses text together with a sealed handle before touching the app (DESK-03)', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        action: {
          type: 'type_into_focused_input',
          text: 'plain',
          sealed_handle: 'SMAT-11111111-1111-1111-1111-111111111111',
        },
      } as unknown as SystemActionInput)
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(keystrokeText).not.toHaveBeenCalled();
  });

  it('classifies an out-of-scope sealed handle as not delivered (DESK-03)', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExec).mockReturnValueOnce('Notes\nBody\nAXTextArea\nNote\ntrue');

    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        action: {
          type: 'type_into_focused_input',
          sealed_handle: 'SMAT-00000000-0000-0000-0000-000000000000',
        },
      } as unknown as SystemActionInput)
    ).rejects.toMatchObject({
      code: 'POLICY_DENIED',
      disposition: { delivery: 'not_delivered', retry: 'safe' },
    });
    expect(keystrokeText).not.toHaveBeenCalled();
  });

  it('returns a TCC denial as awaiting_human_actuation instead of throwing (DESK-01)', async () => {
    const { handleAction } = await import('./index');
    performMouseOperation.mockImplementationOnce(() => {
      throw new Error('macos_accessibility_denied');
    });

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: { type: 'left_click', coordinate: { x: 10, y: 20 } },
    } as unknown as SystemActionInput);

    expect(result).toMatchObject({
      status: 'awaiting_human_actuation',
      pause_kind: 'tcc_accessibility',
      code: 'TCC_ACCESSIBILITY_DENIED',
      disposition: { delivery: 'not_delivered', retry: 'safe' },
      human_actuation: { kind: 'tcc_accessibility' },
    });
    expect(result.human_actuation.resume_check).toBe('macos_permission:accessibility=granted');
  });

  it('guards against focus target drift before typing', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExistsSync).mockReturnValue(true);
    vi.mocked(core.safeReadFile).mockReturnValue(
      JSON.stringify({
        'chat-main': {
          id: 'chat-main',
          application: 'Codex',
          windowTitle: 'Original Chat',
          role: 'AXTextArea',
        },
      })
    );
    vi.mocked(core.safeExec).mockReturnValueOnce(
      'Codex\nDifferent Chat\nAXTextArea\nChat Input\ntrue'
    );

    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        target: {
          executor: 'system',
          focus_target_id: 'chat-main',
        },
        action: {
          type: 'type_into_focused_input',
          text: 'hello',
        },
      } as any)
    ).rejects.toThrow('Focused target guard failed for chat-main');
  });

  it('allows window title prefix matching for remembered targets', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExistsSync).mockReturnValue(true);
    vi.mocked(core.safeReadFile).mockReturnValue(
      JSON.stringify({
        'chat-main': {
          id: 'chat-main',
          application: 'Codex',
          windowTitle: 'Original Chat',
          role: 'AXTextArea',
        },
      })
    );
    vi.mocked(core.safeExec)
      .mockReturnValueOnce('')
      .mockReturnValueOnce('Codex\nOriginal Chat — Updated\nAXTextArea\nChat Input\ntrue')
      .mockReturnValueOnce('');

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      target: {
        executor: 'system',
        focus_target_id: 'chat-main',
        focus_target_match_policy: 'prefix',
      },
      action: {
        type: 'type_into_focused_input',
        text: 'hello',
      },
    } as any);

    expect(result.status).toBe('succeeded');
  });

  it('retries after re-activating the remembered application before failing guard', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExistsSync).mockReturnValue(true);
    vi.mocked(core.safeReadFile).mockReturnValue(
      JSON.stringify({
        'chat-main': {
          id: 'chat-main',
          application: 'Codex',
          windowTitle: 'Original Chat',
          role: 'AXTextArea',
        },
      })
    );
    vi.mocked(core.safeExec)
      .mockReturnValueOnce('')
      .mockReturnValueOnce('OtherApp\nElsewhere\nAXTextArea\nChat Input\ntrue')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('Codex\nOriginal Chat\nAXTextArea\nChat Input\ntrue')
      .mockReturnValueOnce('');

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      target: {
        executor: 'system',
        focus_target_id: 'chat-main',
      },
      action: {
        type: 'type_into_focused_input',
        text: 'hello',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.safeExec).toHaveBeenCalledWith('osascript', [
      '-e',
      'tell application "Codex" to activate',
    ]);
  });

  it('maps keyboard typing into the system pipeline', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'type',
        text: 'hello',
      },
    } as any);

    expect(result.status).toBe('succeeded');
  });

  it('maps voice input toggle into the system pipeline', async () => {
    mockDarwinPlatform();
    const { handleAction } = await import('./index');
    const core = testCore;

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'voice_input_toggle',
        dictation_keycode: 176,
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.safeExec).toHaveBeenCalledWith('osascript', [
      '-e',
      'tell application "System Events" to key code 176',
    ]);
    restorePlatform();
  });

  it('maps left_click into mouse_click execution', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'left_click',
        coordinate: { x: 120, y: 240 },
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(performMouseOperation).toHaveBeenCalledWith({
      type: 'click',
      x: 120,
      y: 240,
      button: 'left',
      count: 1,
    });
  });

  it('returns known app capabilities', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'list_known_app_capabilities',
      },
    } as any);

    expect(result.context.known_app_capabilities).toHaveLength(2);
  });

  it('returns Chrome tabs through the app adapter', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      target: {
        executor: 'system',
        application: 'Google Chrome',
      },
      action: {
        type: 'list_tabs',
      },
    } as any);

    expect(result.context.browser_tabs[1].title).toBe('Docs');
  });

  it('returns terminal targets through the app adapter', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'list_terminal_targets',
      },
    } as any);

    expect(result.context.terminal_targets[1].application).toBe('iTerm2');
    expect(result.context.terminal_targets[1].preferred).toBe(true);
  });

  it('activates a Chrome tab by title', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      target: {
        executor: 'system',
        application: 'Google Chrome',
      },
      action: {
        type: 'activate_tab_by_title',
        title: 'Docs',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(result.context.tab_activation.matched).toBe(true);
  });

  it('activates a Chrome tab by url fragment', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      target: {
        executor: 'system',
        application: 'Google Chrome',
      },
      action: {
        type: 'activate_tab_by_url',
        url: 'docs.example',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(result.context.tab_activation.matched).toBe(true);
  });

  it('blocks close_tab_by_url and creates an approval request when none is supplied', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.closeChromeTabByUrl).mockClear();

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      session_id: 'computer-session-1',
      target: {
        executor: 'system',
        application: 'Google Chrome',
      },
      action: {
        type: 'close_tab_by_url',
        url: 'docs.example',
      },
    } as any);

    expect(result.status).toBe('blocked');
    expect(result.context.approval_request_id).toBe('approval-123');
    expect(core.closeChromeTabByUrl).not.toHaveBeenCalled();
  });

  it('closes a Chrome tab by url when approval is present', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.loadApprovalRequest).mockReturnValue({ status: 'approved' } as any);

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      target: {
        executor: 'system',
        application: 'Google Chrome',
      },
      action: {
        type: 'close_tab_by_url',
        url: 'docs.example',
        approval_request_id: 'approved-req',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.closeChromeTabByUrl).toHaveBeenCalledWith('docs.example', 'Google Chrome');
  });

  it('executes empty_trash through the Finder adapter', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.loadApprovalRequest).mockReturnValue({ status: 'approved' } as any);
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'empty_trash',
        approval_request_id: 'approved-req',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.emptyFinderTrash).toHaveBeenCalled();
  });

  it('blocks empty_trash and creates an approval request when none is supplied', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.emptyFinderTrash).mockClear();

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      session_id: 'computer-session-1',
      action: {
        type: 'empty_trash',
      },
    } as any);

    expect(result.status).toBe('blocked');
    expect(result.context.approval_request_id).toBe('approval-123');
    expect(core.createApprovalRequest).toHaveBeenCalled();
    expect(core.emptyFinderTrash).not.toHaveBeenCalled();
  });

  it('blocks close_tab_by_title and creates an approval request when none is supplied', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.closeChromeTabByTitle).mockClear();

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      session_id: 'computer-session-1',
      target: {
        executor: 'system',
        application: 'Google Chrome',
      },
      action: {
        type: 'close_tab_by_title',
        title: 'Docs',
      },
    } as any);

    expect(result.status).toBe('blocked');
    expect(result.context.approval_request_id).toBe('approval-123');
    expect(core.createApprovalRequest).toHaveBeenCalled();
    expect(core.closeChromeTabByTitle).not.toHaveBeenCalled();
  });

  it('closes a Chrome tab by title when approval is present', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.loadApprovalRequest).mockReturnValue({ status: 'approved' } as any);

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      target: {
        executor: 'system',
        application: 'Google Chrome',
      },
      action: {
        type: 'close_tab_by_title',
        title: 'Docs',
        approval_request_id: 'approved-req',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.closeChromeTabByTitle).toHaveBeenCalledWith('Docs', 'Google Chrome');
  });

  it('reveals a path through Finder', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'reveal_path',
        path: '/tmp/demo.txt',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.revealFinderPath).toHaveBeenCalledWith('/tmp/demo.txt');
  });

  it('opens a path through Finder', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'open_path',
        path: '/tmp/demo-folder',
      },
    } as any);

    expect(result.status).toBe('succeeded');
    expect(core.openFinderPath).toHaveBeenCalledWith('/tmp/demo-folder');
  });

  it('handles pipeline action with empty steps', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      action: 'pipeline',
      steps: [],
    } as any);

    expect(result.status).toBe('succeeded');
    expect(result.results).toHaveLength(0);
  });

  it('handles max_steps limit in pipeline', async () => {
    const { handleAction } = await import('./index');
    const steps = Array.from({ length: 3 }, (_, i) => ({
      type: 'apply' as const,
      op: 'log',
      params: { message: `step ${i}` },
    }));

    await expect(
      handleAction({ action: 'pipeline', steps, options: { max_steps: 2 } } as any)
    ).rejects.toThrow('[SAFETY_LIMIT]');
  });

  it('handles right_click action', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'right_click',
        coordinate: { x: 100, y: 200 },
      },
    } as any);

    expect(result.status).toBe('succeeded');
  });

  it('handles mouse_move action', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'mouse_move',
        coordinate: { x: 300, y: 400 },
      },
    } as any);

    expect(result.status).toBe('succeeded');
  });

  it('handles key action', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'key',
        key: 'Enter',
      },
    } as any);

    expect(result.status).toBe('succeeded');
  });

  it('handles double_click action', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'double_click',
        coordinate: { x: 100, y: 200 },
      },
    } as any);

    expect(result.status).toBe('succeeded');
  });

  it('handles screenshot via pipeline API', async () => {
    const { handleAction } = await import('./index');
    const core = testCore;
    vi.mocked(core.safeExistsSync).mockReturnValue(true);

    const result = await handleAction({
      action: 'pipeline',
      steps: [{ type: 'capture', op: 'screenshot', params: {} }],
    } as any);

    expect(result.status).toBe('succeeded');
    expect(result.context.screenshot_path).toBeDefined();
    expect(result.context.screenshot_display_index).toBe(0);
    expect(result.context.screenshot_display_name).toBe('Built-in Retina Display');
  });
});

describe('system-actuator new OS automation ops (pipeline mode)', () => {
  describe('capture ops', () => {
    it('probe: allows an explicitly opted-in final symlink for read-only health checks', async () => {
      const { handleAction } = await import('./index');
      testCore.safeExistsSync.mockReturnValue(true);
      testCore.safeStat.mockReturnValue({ isDirectory: () => true });

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'probe',
            params: { path: 'node_modules', allow_symlink_leaf: true, export_as: 'node_modules' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.node_modules).toEqual({
        path: 'node_modules',
        exists: true,
        kind: 'dir',
      });
      expect(assertSafeRepositoryPath).toHaveBeenCalledWith(
        expect.stringMatching(/[/\\]node_modules/),
        { allowMissingLeaf: true, allowSymlinkLeaf: true }
      );
    });

    it('probe_active_profile: resolves relative paths against the active profile', async () => {
      const { handleAction } = await import('./index');
      const core = await import('@agent/core/profile-root');
      const secureIo = await import('@agent/core/secure-io');
      vi.mocked(core.resolveActiveProfileRoot).mockReturnValue('/tmp/customer/acme');
      vi.mocked(secureIo.safeExistsSync).mockReturnValue(true);

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'probe_active_profile',
            params: { path: 'my-identity.json', export_as: 'identity' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(secureIo.safeExistsSync).toHaveBeenCalledWith(
        expect.stringMatching(/[/\\]tmp[/\\]customer[/\\]acme[/\\]my-identity\.json$/)
      );
      expect(result.context.identity).toEqual({
        path: 'my-identity.json',
        exists: true,
        kind: 'file',
      });
    });

    it('probe_active_profile: rejects absolute and traversal paths', async () => {
      const { handleAction } = await import('./index');

      for (const pathValue of ['../secret', '/etc/passwd']) {
        const result = await handleAction({
          action: 'pipeline',
          steps: [{ type: 'capture', op: 'probe_active_profile', params: { path: pathValue } }],
        } as any);

        expect(result.status).toBe('failed');
        expect(result.results[0].error).toContain('safe profile-relative path');
      }
    });

    it('screenshot: creates dir when missing and returns path', async () => {
      const { handleAction } = await import('./index');
      const core = await import('@agent/core/secure-io');
      vi.mocked(core.safeExistsSync).mockReturnValueOnce(false);

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'screenshot', params: { export_as: 'shot' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(core.safeMkdir).toHaveBeenCalledWith(expect.stringContaining('screenshots'), {
        recursive: true,
      });
      expect(typeof result.context.shot).toBe('string');
    });

    it('screenshot: uses custom path param', async () => {
      const { handleAction } = await import('./index');
      const core = await import('@agent/core/secure-io');
      vi.mocked(core.safeExistsSync).mockReturnValue(true);

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'screenshot',
            params: { path: 'active/shared/tmp/snap.png', export_as: 'snap' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(String(result.context.snap)).toContain('snap.png');
    });

    it('screenshot: defaults to primary display when display_index is omitted', async () => {
      const { handleAction } = await import('./index');
      const core = await import('@agent/core/secure-io');
      vi.mocked(core.safeExistsSync).mockReturnValue(true);

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'screenshot', params: { export_as: 'shot' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      const screenFactory = vi.mocked(createScreenCaptureBridge).mock.results.at(-1)?.value;
      expect(screenFactory?.captureScreenshot).toHaveBeenCalledWith(
        expect.objectContaining({ display_index: 0 })
      );
      expect(createScreenDisplayInventoryBridge).toHaveBeenCalled();
    });

    it('screenshot: resolves display_name to a display index', async () => {
      const { handleAction } = await import('./index');
      const core = testCore;
      vi.mocked(core.safeExistsSync).mockReturnValue(true);

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'screenshot',
            params: { export_as: 'shot', display_name: 'DELL U2720Q' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      const screenFactory = vi.mocked(createScreenCaptureBridge).mock.results.at(-1)?.value;
      expect(screenFactory?.captureScreenshot).toHaveBeenCalledWith(
        expect.objectContaining({ display_index: 1 })
      );
      expect(createScreenDisplayInventoryBridge).toHaveBeenCalled();
    });

    it.each([
      { title: undefined, matchPolicy: 'strict' },
      { title: 'Downloads', matchPolicy: 'contains' },
    ])(
      'screenshot: resolves a native Finder window without activating it ($title)',
      async ({ title, matchPolicy }) => {
        mockDarwinPlatform();
        const { handleAction } = await import('./index');
        const core = testCore;
        vi.mocked(core.safeExistsSync).mockReturnValue(true);

        const result = await handleAction({
          action: 'pipeline',
          steps: [
            {
              type: 'capture',
              op: 'screenshot',
              params: {
                export_as: 'shot',
                application: 'Finder',
                window_title: title,
                window_match_policy: matchPolicy,
              },
            },
          ],
        } as any);

        expect(result.status).toBe('succeeded');
        expect(activateApplication).not.toHaveBeenCalled();
        expect(activateWindowByTitle).not.toHaveBeenCalled();
        const screenFactory = vi.mocked(createScreenCaptureBridge).mock.results.at(-1)?.value;
        expect(screenFactory?.captureScreenshot).toHaveBeenCalledWith(
          expect.objectContaining({
            capture_mode: 'focused_window',
            window_target: { application: 'Finder', title, matchPolicy },
          })
        );
        expect(result.context.screenshot_window_selection_source).toBe(
          title ? 'window_title' : 'application'
        );
      }
    );

    it('record_screen: writes a bounded MP4 through the canonical recording bridge', async () => {
      const { handleAction } = await import('./index');
      const core = await import('@agent/core/secure-io');
      vi.mocked(core.safeExistsSync).mockReturnValue(true);

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'record_screen',
            params: {
              output: 'active/shared/tmp/canonical-recording.mp4',
              duration: 2,
              fps: 10,
              display_index: 0,
              export_as: 'recording',
            },
          },
        ],
      });

      expect(result.status).toBe('succeeded');
      const recordingFactory = vi.mocked(createScreenRecordingBridge).mock.results.at(-1)?.value;
      expect(recordingFactory?.probe).toHaveBeenCalled();
      expect(recordingFactory?.recordToMp4).toHaveBeenCalledWith(
        expect.stringContaining('canonical-recording.mp4'),
        expect.objectContaining({
          display_index: 0,
          max_frames: 20,
          fps: 10,
        })
      );
      expect(result.context.recording).toEqual(
        expect.objectContaining({ status: 'succeeded', output_path: expect.any(String) })
      );
    });

    it('record_audio: records one input to a governed file path', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'record_audio',
            params: {
              targets: ['Built-in Microphone'],
              output: 'active/shared/tmp/canonical-mic.wav',
              duration: 4,
              export_as: 'mic',
            },
          },
        ],
      });

      expect(result.status).toBe('succeeded');
      const audioFactory = vi
        .mocked(createVirtualAudioInputRecordingBridge)
        .mock.results.at(-1)?.value;
      expect(audioFactory?.recordOnInputs).toHaveBeenCalledWith(
        ['Built-in Microphone'],
        expect.objectContaining({
          duration_sec: 4,
          output_path: expect.stringContaining('canonical-mic.wav'),
        })
      );
      expect(result.context.mic).toEqual(
        expect.objectContaining({ status: 'succeeded', duration_sec: 4 })
      );
      expect(result.context.mic.recordings).toHaveLength(1);
    });

    it('record_audio: refuses a file output when several inputs are selected', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'record_audio',
            params: { output: 'active/shared/tmp/combined.wav', duration: 2 },
          },
        ],
      });

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/needs exactly one input/);
    });

    it('record_audio: fail-closes on invalid durations instead of silently defaulting', async () => {
      const { handleAction } = await import('./index');

      for (const duration of [0, -2, 'abc']) {
        const result = await handleAction({
          action: 'pipeline',
          steps: [
            {
              type: 'capture',
              op: 'record_audio',
              params: { targets: ['Built-in Microphone'], duration },
            },
          ],
        });
        expect(result.status).toBe('failed');
        expect(result.results[0].error).toMatch(/duration must be 1-300/);
      }
    });

    it('capture_photo: saves a camera still to a governed path', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'capture_photo',
            params: {
              path: 'active/shared/tmp/canonical-photo.jpg',
              export_as: 'photo',
            },
          },
        ],
      });

      expect(result.status).toBe('succeeded');
      const cameraFactory = vi.mocked(createVirtualCameraBridge).mock.results.at(-1)?.value;
      expect(cameraFactory?.capturePhoto).toHaveBeenCalledWith(
        expect.objectContaining({
          save_path: expect.stringContaining('canonical-photo.jpg'),
          camera_intent: 'reference',
        })
      );
      expect(result.context.photo).toContain('canonical-photo.jpg');
      expect(result.context.photo_path).toContain('canonical-photo.jpg');
    });

    it('record_camera: records a bounded low-fps MP4 from photo-per-frame capture', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'record_camera',
            params: {
              output: 'active/shared/tmp/canonical-camera.mp4',
              duration: 4,
              export_as: 'cam',
            },
          },
        ],
      });

      expect(result.status).toBe('succeeded');
      const cameraFactory = vi.mocked(createVirtualCameraBridge).mock.results.at(-1)?.value;
      expect(cameraFactory?.captureStream).toHaveBeenCalledWith(
        expect.objectContaining({ max_frames: 8, camera_intent: 'record' })
      );
      expect(writeVideoFramesToMp4).toHaveBeenCalledWith(
        expect.stringContaining('canonical-camera.mp4'),
        expect.anything(),
        expect.objectContaining({ fps: 2 })
      );
      expect(result.context.cam).toEqual(
        expect.objectContaining({
          status: 'succeeded',
          output_path: expect.stringContaining('canonical-camera.mp4'),
          frame_count: 8,
        })
      );
    });

    it('record_camera: rejects durations beyond the photo-per-frame budget', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'record_camera', params: { duration: 61 } }],
      });

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/1-60 seconds/);
    });

    it('record_camera: fail-closes on invalid fps instead of silently clamping', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'record_camera', params: { duration: 3, fps: 30 } }],
      });

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/fps must be 1-5/);
    });

    it('screen_stream: captures repeated screen frames via bridge', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'test_screen_stream',
            params: { export_as: 'screen_stream_test', max_frames: 2 },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.screen_stream_test.frame_count).toBe(2);
      expect(result.context.screen_stream_test.selected_display_index).toBe(0);
      expect(result.context.screen_stream_test.display_selection_source).toBe('primary');
    });

    it('screen_stream: resolves display_name to a display index', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'test_screen_stream',
            params: { export_as: 'screen_stream_test', max_frames: 2, display_name: 'DELL U2720Q' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.screen_stream_test.selected_display_index).toBe(1);
      expect(result.context.screen_stream_test.selected_display_name).toBe('DELL U2720Q');
      expect(result.context.screen_stream_test.display_selection_source).toBe('display_name');
    });

    it('screen_mp4_roundtrip: records and reimports screen frames', async () => {
      const { handleAction } = await import('./index');
      const core = testCore;
      vi.mocked(core.safeExistsSync).mockReturnValue(true);

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'test_screen_mp4_roundtrip',
            params: { export_as: 'screen_roundtrip', max_frames: 2 },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.screen_roundtrip.imported_frame_count).toBe(2);
      expect(result.context.screen_roundtrip.output_path).toContain('screen-roundtrip');
      expect(result.context.screen_roundtrip.selected_display_index).toBe(0);
      expect(result.context.screen_roundtrip.display_selection_source).toBe('primary');
    });

    it('clipboard_read: returns clipboard content', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'clipboard_read', params: { export_as: 'clip' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.clip).toBe('clipboard text');
    });

    it('get_focused_input: returns focused UI element state', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'get_focused_input', params: { export_as: 'focus' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.focus as any).width).toBeUndefined();
      expect(result.context.focus).toBeDefined();
    });

    it('get_screen_size: returns width and height', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'get_screen_size', params: { export_as: 'sz' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.sz as any).width).toBe(1920);
      expect((result.context.sz as any).height).toBe(1080);
    });

    it('resolve_path: resolves a repo-relative path to a machine-local absolute path', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'resolve_path',
            params: { mode: 'resolve', path: 'knowledge/x.md', export_as: 'p' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.p).toBe('/tmp/kyberion/knowledge/x.md');
    });

    it('resolve_path: to_relative collapses an absolute path back to repo-relative (portable)', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'resolve_path',
            params: { mode: 'to_relative', path: '/tmp/kyberion/scripts/run.ts', export_as: 'p' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.p).toBe('scripts/run.ts');
    });

    it('resolve_path: normalize flags a foreign absolute path without rewriting it', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'resolve_path',
            params: { mode: 'normalize', path: '/opt/elsewhere/data.json', export_as: 'p' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.p).toEqual({ path: '/opt/elsewhere/data.json', foreign: true });
    });

    it('resolve_path: domain modes resolve under the project root', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'resolve_path',
            params: { mode: 'shared', path: 'tmp/run.json', export_as: 'shared_p' },
          },
          {
            type: 'capture',
            op: 'resolve_path',
            params: { mode: 'tmp', path: 'run.json', export_as: 'tmp_p' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.shared_p).toBe('/tmp/kyberion/active/shared/tmp/run.json');
      expect(result.context.tmp_p).toBe('/tmp/kyberion/active/shared/tmp/run.json');
    });

    it('resolve_path: rejects an unsupported mode', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'resolve_path',
            params: { mode: 'bogus', path: 'x', export_as: 'p' },
          },
        ],
      } as any);

      expect(result.status).toBe('failed');
    });

    it('list_input_devices: returns input inventory', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'list_input_devices', params: { export_as: 'inputs' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.inputs as any).keyboards.map((d: any) => d.name)).toContain(
        'MINILA-R Convertible'
      );
      expect((result.context.inputs as any).mice.map((d: any) => d.name)).toContain('ERGO M575SP');
      expect(createVirtualInputDeviceInventoryBridge).toHaveBeenCalled();
    });

    it('list_displays: returns display inventory', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'list_displays', params: { export_as: 'displays' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.displays as any).inventory.displays.map((d: any) => d.name)).toContain(
        'DELL U2720Q'
      );
      expect((result.context.displays as any).primary_display.name).toBe('Built-in Retina Display');
      expect((result.context.displays as any).display_count).toBe(2);
      expect(createScreenDisplayInventoryBridge).toHaveBeenCalled();
    });

    it('list_media_devices: returns selected audio and camera bridges', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'list_media_devices', params: { export_as: 'media' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.media as any).audio.selected_devices.input).toBe(
        'Built-in Microphone'
      );
      expect((result.context.media as any).audio.selected_devices.output).toBe('Built-in Output');
      expect((result.context.media as any).camera.selected_camera).toBe('FaceTime HD Camera');
      expect((result.context.media as any).supported_actions).toBeTruthy();
      expect(createVirtualMediaDeviceControlBridge).toHaveBeenCalled();
    });

    it('list_tool_runtimes: returns governed runtime inventory', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          { type: 'capture', op: 'list_tool_runtimes', params: { export_as: 'tool_runtimes' } },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.tool_runtimes as any).default_tool_id).toBe('mflux');
      expect(
        (result.context.tool_runtimes as any).tools.map((tool: any) => tool.tool_id)
      ).toContain('mflux');
      expect((result.context.tool_runtimes as any).tools[0].lifecycle_stage).toBe('trial');
      expect(listToolRuntimeInventory).toHaveBeenCalledWith('trial');
    });

    it('list_service_runtimes: returns governed service runtime inventory', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'list_service_runtimes',
            params: { export_as: 'service_runtimes' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.service_runtimes as any).default_service_id).toBe('comfyui');
      expect(
        (result.context.service_runtimes as any).services.map((service: any) => service.service_id)
      ).toContain('comfyui');
      expect((result.context.service_runtimes as any).services[0].lifecycle_stage).toBe('trial');
      expect(listServiceRuntimeInventory).toHaveBeenCalledWith('trial');
    });

    it('control_media_devices: returns host provisioning plan for add/remove', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'control_media_devices',
            params: { action: 'add', scope: 'audio', export_as: 'control' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.control as any).status).toBe('blocked');
      expect((result.context.control as any).host_plan.notes).toContain('host setup required');
      expect(createVirtualMediaDeviceControlBridge).toHaveBeenCalled();
    });

    it('test_audio_outputs: returns per-output playback results', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'test_audio_outputs', params: { export_as: 'audio_test' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(
        (result.context.audio_test as any).outputs.map((entry: any) => entry.device_name)
      ).toContain('Built-in Output');
      expect(createVirtualAudioOutputPlaybackBridge).toHaveBeenCalled();
    });

    it('test_audio_inputs: returns per-input recording results', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          { type: 'capture', op: 'test_audio_inputs', params: { export_as: 'audio_input_test' } },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(
        (result.context.audio_input_test as any).recordings.map((entry: any) => entry.device_name)
      ).toContain('Built-in Microphone');
      expect(createVirtualAudioInputRecordingBridge).toHaveBeenCalled();
    });

    it('test_camera_stream: returns camera frames through a video bus', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'test_camera_stream',
            params: { export_as: 'camera_stream_test', frame_count: 2, frame_interval_ms: 0 },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.camera_stream_test as any).bridge_id).toBe('virtual-camera-bridge');
      expect((result.context.camera_stream_test as any).backend).toBe('stub');
      expect((result.context.camera_stream_test as any).selected_camera).toBe('FaceTime HD Camera');
      expect((result.context.camera_stream_test as any).frame_count).toBe(2);
      expect((result.context.camera_stream_test as any).frames).toHaveLength(2);
      expect(createVirtualCameraBridge).toHaveBeenCalled();
      expect(StubVideoFrameBus).toHaveBeenCalled();
    });

    it('test_camera_mp4_roundtrip: exports and re-imports camera frames through mp4', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'test_camera_mp4_roundtrip',
            params: { export_as: 'camera_mp4_roundtrip', frame_count: 2, frame_interval_ms: 0 },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.camera_mp4_roundtrip as any).bridge_id).toBe('virtual-camera-bridge');
      expect((result.context.camera_mp4_roundtrip as any).exported_frame_count).toBe(2);
      expect((result.context.camera_mp4_roundtrip as any).imported_frame_count).toBe(2);
      expect((result.context.camera_mp4_roundtrip as any).exported_mp4_path).toContain('.mp4');
      expect(writeVideoFramesToMp4).toHaveBeenCalled();
      expect(pipeMp4ToVideoFrameBus).toHaveBeenCalled();
    });

    it('test_camera_injection: injects an mp4 through the camera injection bridge', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'test_camera_injection',
            params: {
              export_as: 'camera_injection_test',
              input_mp4_path: 'active/shared/tmp/in.mp4',
            },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.camera_injection_test as any).bridge_id).toBe(
        'virtual-camera-injection-bridge'
      );
      expect((result.context.camera_injection_test as any).status).toBe('succeeded');
      expect((result.context.camera_injection_test as any).mode).toBe('replay');
      expect((result.context.camera_injection_test as any).source_path).toMatch(
        /active[/\\]shared[/\\]tmp[/\\]in\.mp4/
      );
      expect(createVirtualCameraInjectionBridge).toHaveBeenCalled();
    });

    it('window_list: returns windows for the given application', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'window_list',
            params: { application: 'Finder', export_as: 'wins' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.wins as string[]).length).toBe(2);
      expect(getWindowList).toHaveBeenCalledWith('Finder');
    });

    it('macos_automation_probe: returns the shared capability and app catalog', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'macos_automation_probe', params: { export_as: 'macos' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(result.context.macos).toMatchObject({
        bridge_id: 'macos-automation-bridge',
        available: true,
        permissions: { automation: 'granted', accessibility: 'granted' },
        capabilities: [{ application: 'Finder', adapter: 'file_manager' }],
      });
      expect(macosAutomationBridge.probe).toHaveBeenCalled();
      expect(macosAutomationBridge.listCapabilities).toHaveBeenCalled();
    });

    it('window_list: throws when application param is missing', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'window_list', params: { export_as: 'wins' } }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/application/);
    });

    it('chrome_tab_list: returns tabs using default browser', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'chrome_tab_list', params: { export_as: 'tabs' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect((result.context.tabs as any[]).length).toBe(2);
      expect(listChromeTabs).toHaveBeenCalledWith('Google Chrome');
    });

    it('chrome_tab_list: uses custom application param', async () => {
      const { handleAction } = await import('./index');

      await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'capture',
            op: 'chrome_tab_list',
            params: { application: 'Brave Browser', export_as: 'tabs' },
          },
        ],
      } as any);

      expect(listChromeTabs).toHaveBeenCalledWith('Brave Browser');
    });
  });

  describe('apply ops', () => {
    it('scroll: routes through the platform-neutral pointer contract', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          { type: 'apply', op: 'scroll', params: { x: 100, y: 200, direction: 'down', amount: 5 } },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(performMouseOperation).toHaveBeenCalledWith({
        type: 'scroll',
        x: 100,
        y: 200,
        direction: 'down',
        amount: 5,
      });
    });

    it('drag: routes through the platform-neutral pointer contract', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          { type: 'apply', op: 'drag', params: { from_x: 10, from_y: 20, to_x: 300, to_y: 400 } },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(performMouseOperation).toHaveBeenCalledWith({
        type: 'drag',
        fromX: 10,
        fromY: 20,
        toX: 300,
        toY: 400,
      });
    });

    it('notify: calls systemNotify with title, message and subtitle', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'notify',
            params: { title: 'Hi', message: 'Done', subtitle: 'detail' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(systemNotify).toHaveBeenCalledWith('Hi', 'Done', 'detail');
    });

    it('system_notify: calls systemNotify with title, message and subtitle', async () => {
      const { handleAction } = await import('./index');
      const core = await import('@agent/core/core');

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'system_notify',
            params: { title: 'Hi', message: 'Done', subtitle: 'detail' },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(systemNotify).toHaveBeenCalledWith('Hi', 'Done', 'detail');
      expect(vi.mocked(core.logger.warn)).toHaveBeenCalledWith(
        '[system-actuator] alias "system_notify" is deprecated; use "notify" instead.'
      );
    });

    it('system_notify: works without subtitle', async () => {
      const { handleAction } = await import('./index');

      await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'system_notify', params: { title: 'Hi', message: 'Done' } }],
      } as any);

      expect(systemNotify).toHaveBeenCalledWith('Hi', 'Done', undefined);
    });

    it('open_url: rejects missing url input with contract validation', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'open_url', params: {} }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/\[INVALID_OP_INPUT\] system:open_url/);
      expect(result.results[0].error).toMatch(/url/);
    });

    it('write_file: rejects missing path input with contract validation', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'write_file', params: { content: 'hello' } }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/\[INVALID_OP_INPUT\] system:write_file/);
      expect(result.results[0].error).toMatch(/path/);
    });

    it('read_json: rejects missing path input with contract validation', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'capture', op: 'read_json', params: {} }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/\[INVALID_OP_INPUT\] system:read_json/);
      expect(result.results[0].error).toMatch(/path/);
    });

    it('open_file: rejects missing path input with contract validation', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'open_file', params: {} }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/\[INVALID_OP_INPUT\] system:open_file/);
      expect(result.results[0].error).toMatch(/path/);
    });

    it('clipboard_write: calls clipboardWrite with text', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'clipboard_write', params: { text: 'hello world' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(clipboardWrite).toHaveBeenCalledWith('hello world');
    });

    it('app_quit: calls quitApplication with app name', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'app_quit', params: { application: 'Finder' } }],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(quitApplication).toHaveBeenCalledWith('Finder');
    });

    it('app_launch: starts an application through the platform adapter', async () => {
      const { handleAction } = await import('./index');
      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'app_launch', params: { application: 'notepad.exe' } }],
      } as Parameters<typeof handleAction>[0]);

      expect(result.status).toBe('succeeded');
      expect(launchApplication).toHaveBeenCalledWith('notepad.exe');
    });

    it('window_maximize: targets a window by application and title', async () => {
      const { handleAction } = await import('./index');
      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'window_maximize',
            params: {
              application: 'chrome',
              window_title: 'Docs',
              match_policy: 'strict',
            },
          },
        ],
      } as Parameters<typeof handleAction>[0]);

      expect(result.status).toBe('succeeded');
      expect(setWindowState).toHaveBeenCalledWith('chrome', 'Docs', 'maximize', 'strict');
    });

    it('window_focus: targets a window by application and title', async () => {
      const { handleAction } = await import('./index');
      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'window_focus',
            params: { application: 'chrome', window_title: 'Docs', match_policy: 'strict' },
          },
        ],
      } as Parameters<typeof handleAction>[0]);

      expect(result.status).toBe('succeeded');
      expect(activateWindowByTitle).toHaveBeenCalledWith('chrome', 'Docs', 'strict');
    });

    it('window_focus: rejects an unknown match_policy instead of passing it through', async () => {
      const { handleAction } = await import('./index');
      activateWindowByTitle.mockClear();
      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'window_focus',
            params: { application: 'chrome', window_title: 'Docs', match_policy: 'regex' },
          },
        ],
      } as Parameters<typeof handleAction>[0]);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/match_policy must be strict, prefix or contains/);
      expect(activateWindowByTitle).not.toHaveBeenCalled();
    });

    it('open_url: refuses a file:// URL outside the repository', async () => {
      const { handleAction } = await import('./index');
      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'open_url', params: { url: 'file:///etc/passwd' } }],
      } as Parameters<typeof handleAction>[0]);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/(?:repo|repository) root/);
    });

    it('regex_extract: requires export_as instead of writing ctx["undefined"]', async () => {
      const { handleAction } = await import('./index');
      const result = await handleAction({
        action: 'pipeline',
        context: { last_capture: 'v=42' },
        steps: [{ type: 'transform', op: 'regex_extract', params: { pattern: 'v=(\\d+)' } }],
      } as Parameters<typeof handleAction>[0]);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/requires export_as/);
    });

    it('rejects a non-text export_as context key', async () => {
      const { handleAction } = await import('./index');
      const result = await handleAction({
        action: 'pipeline',
        steps: [
          { type: 'apply', op: 'clipboard_write', params: { text: 'x', export_as: { k: 1 } } },
        ],
      } as Parameters<typeof handleAction>[0]);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/export_as must be a context key string/);
    });

    it('app_quit: rejects missing application input with contract validation', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'app_quit', params: {} }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/\[INVALID_OP_INPUT\] system:app_quit/);
      expect(result.results[0].error).toMatch(/application/);
    });

    it('open_file: opens file within repo root on darwin', async () => {
      mockDarwinPlatform();
      const { handleAction } = await import('./index');
      const core = testCore;

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          { type: 'apply', op: 'open_file', params: { path: 'active/shared/tmp/report.html' } },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(core.safeExec).toHaveBeenCalledWith(
        'open',
        [expect.stringContaining('report.html')],
        expect.any(Object)
      );
      restorePlatform();
    });

    it('voice_input_toggle: sends the macOS dictation key code', async () => {
      mockDarwinPlatform();
      const { handleAction } = await import('./index');
      const core = testCore;

      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'voice_input_toggle',
            params: { dictation_keycode: 176 },
          },
        ],
      } as any);

      expect(result.status).toBe('succeeded');
      expect(core.safeExec).toHaveBeenCalledWith('osascript', [
        '-e',
        'tell application "System Events" to key code 176',
      ]);
      restorePlatform();
    });
  });

  describe('security guards', () => {
    it('run_applescript: throws when KYBERION_ALLOW_UNSAFE_SHELL is not set', async () => {
      const savedEnv = process.env.KYBERION_ALLOW_UNSAFE_SHELL;
      delete process.env.KYBERION_ALLOW_UNSAFE_SHELL;

      const { handleAction } = await import('./index');
      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'run_applescript', params: { script: 'return "hi"' } }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/SECURITY|disabled/i);

      process.env.KYBERION_ALLOW_UNSAFE_SHELL = savedEnv;
    });

    it('process_kill: throws when KYBERION_ALLOW_UNSAFE_SHELL is not set', async () => {
      const savedEnv = process.env.KYBERION_ALLOW_UNSAFE_SHELL;
      delete process.env.KYBERION_ALLOW_UNSAFE_SHELL;

      const { handleAction } = await import('./index');
      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'process_kill', params: { pid: 12345 } }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/SECURITY|disabled/i);

      process.env.KYBERION_ALLOW_UNSAFE_SHELL = savedEnv;
    });

    it('unknown op: suggests a close system op name', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'open_ur', params: {} }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/\[UNKNOWN_OP\] Unknown op: open_ur/);
      expect(result.results[0].error).toMatch(/open_url/);
    });

    it('open_file: rejects path traversal outside repo root', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'open_file', params: { path: '../../etc/passwd' } }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/(?:repo|repository) root/);
    });

    it('open_file: throws when path param is missing', async () => {
      const { handleAction } = await import('./index');

      const result = await handleAction({
        action: 'pipeline',
        steps: [{ type: 'apply', op: 'open_file', params: {} }],
      } as any);

      expect(result.status).toBe('failed');
      expect(result.results[0].error).toMatch(/path/);
    });

    it('describeOps: exposes the registered system ops by kind', async () => {
      const { describeOps } = await import('./index');
      const ops = describeOps();

      expect(ops).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ op: 'shell', kind: 'capture' }),
          expect.objectContaining({ op: 'voice_input_toggle', kind: 'apply' }),
          expect.objectContaining({ op: 'if', kind: 'control' }),
        ])
      );
      expect(ops.find((op) => op.op === 'write_file')).toEqual(
        expect.objectContaining({
          input_schema: expect.objectContaining({
            type: 'object',
            required: ['path'],
          }),
        })
      );
    });
  });
});
