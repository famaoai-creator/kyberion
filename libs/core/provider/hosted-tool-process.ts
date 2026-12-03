/**
 * One headless provider CLI run for a hosted-tool call (discovery or invoke).
 *
 * The child gets only proxy / CA variables on top of the secure-io defaults,
 * stdout is capped, stderr (which may echo account details) is drained and never
 * surfaced, a timeout escalates SIGTERM to SIGKILL, and the promise settles only
 * when the child has closed. Without `cwd` the run happens in a registered
 * scratch workspace that is deleted afterwards.
 */
import { safeSpawn } from '../secure-io.js';
import {
  createScratchWorkspace,
  deleteRegisteredWorkspace,
} from '../workforce/workspace-ledger.js';

const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const PASSTHROUGH_ENV = ['NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

export async function runHostedToolProcess(
  bin: string,
  argv: string[],
  timeoutMs: number,
  options: { cwd?: string } = {}
): Promise<string> {
  const workspace = options.cwd ? undefined : createScratchWorkspace({});
  const env = Object.fromEntries(
    PASSTHROUGH_ENV.filter((key) => process.env[key]).map((key) => [key, process.env[key]])
  );
  try {
    const child = safeSpawn(bin, argv, { cwd: options.cwd ?? workspace!.path, env });
    return await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let failure: Error | undefined;
      const stop = (error: Error) => {
        if (failure) return;
        failure = error;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
      };
      const timer = setTimeout(() => stop(new Error('hosted_tool_timeout')), timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_STDOUT_BYTES) stop(new Error('hosted_tool_output_too_large'));
        else chunks.push(chunk);
      });
      child.stderr.on('data', () => undefined);
      child.on('error', (error) => {
        failure ??= error;
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
        else reject(new Error(`hosted_tool_exit_${code}`));
      });
    });
  } finally {
    if (workspace) deleteRegisteredWorkspace(workspace.id);
  }
}
