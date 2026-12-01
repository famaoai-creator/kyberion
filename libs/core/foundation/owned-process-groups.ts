/**
 * Process groups started for cancellable commands. A detached group no longer
 * receives the terminal's SIGINT, so every group still running is killed when
 * this process exits. Signal handlers that end the process (the pipeline CLI,
 * daemons) leave through `process.exit`, which runs this hook.
 */
const ownedProcessGroups = new Set<number>();
let exitHookInstalled = false;

function killOwnedProcessGroups(): void {
  for (const groupId of ownedProcessGroups) {
    try {
      process.kill(-groupId, 'SIGKILL');
    } catch {
      // The group already ended.
    }
  }
  ownedProcessGroups.clear();
}

export function trackOwnedProcessGroup(groupId: number): void {
  ownedProcessGroups.add(groupId);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', killOwnedProcessGroups);
}

/** Forget a group once its leader closed, so a recycled pid is never signalled. */
export function releaseOwnedProcessGroup(groupId: number): void {
  ownedProcessGroups.delete(groupId);
}
