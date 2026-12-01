/**
 * Runtime capability of the restricted evaluation probe.
 *
 * The probe declares `process` enforcement for filesystem, child-process and
 * network restrictions. Node enforces network denial under `--permission`
 * only on runtimes that recognize `--allow-net`; older runtimes (Node 24)
 * report `process.permission.has('net') === false` while still allowing
 * `fetch`. Admission therefore refuses those runtimes instead of declaring an
 * enforcement level the child cannot hold.
 */
export function nodeNetworkPermissionSupported(): boolean {
  return process.allowedNodeEnvironmentFlags.has('--allow-net');
}
