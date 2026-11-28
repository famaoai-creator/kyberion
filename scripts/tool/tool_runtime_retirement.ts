import type { ToolRuntimeInventoryItem } from '@agent/core/tool/tool-runtime-registry';

const storageOwner = {
  managed_binary: 'kyberion',
  managed_python: 'kyberion',
  external_installer: 'external_installer',
  existing_runtime: 'preexisting',
} as const;

const nextSteps = {
  kyberion:
    'Review the recorded managed environment and confirm that dependent work and processes have stopped.',
  external_installer:
    'Use the original installer to review ownership and host-wide dependencies before removal.',
  preexisting:
    'Identify the host owner responsible for the existing tool and review its dependencies.',
  unknown: 'Verify the installation origin before planning any file removal.',
} as const;

export function previewToolRuntimeRetirement(item: {
  tool: Pick<ToolRuntimeInventoryItem['tool'], 'tool_id' | 'status'>;
  state: Pick<NonNullable<ToolRuntimeInventoryItem['state']>, 'status' | 'provenance'> | null;
  managed_env_path: string;
}) {
  const origin = item.state?.provenance?.installation_origin;
  const owner = origin ? storageOwner[origin] : 'unknown';
  return {
    tool_id: item.tool.tool_id,
    scope: 'host',
    registry_status: item.tool.status,
    recorded_state: item.state?.status ?? null,
    installation_origin: origin ?? null,
    storage_owner: owner,
    ...(owner === 'kyberion' ? { managed_environment: item.managed_env_path } : {}),
    running_processes: 'not_verified',
    process_guide_argv: ['pnpm', 'kyberion', 'info', 'process-actuator'],
    steps: [
      ...(item.tool.status === 'disabled'
        ? []
        : ['Disable this entry through the reviewed tool registry before retiring it.']),
      nextSteps[owner],
    ],
  };
}
