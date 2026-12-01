import { writeFileSync, unlinkSync } from 'node:fs';

const permissions = process.permission;
if (!permissions?.has('fs.write', process.cwd()) || permissions.has('child')) {
  throw new Error('Unexpected sandbox process permissions');
}
// The staged run directory is the only writable root — an over-wide
// --allow-fs-write would pass the check above, so probe an outside path.
let outsideWriteCode;
try {
  writeFileSync('../probe-escape-check.txt', 'x');
  unlinkSync('../probe-escape-check.txt');
} catch (error) {
  outsideWriteCode = error.code;
}
if (outsideWriteCode !== 'ERR_ACCESS_DENIED') {
  throw new Error(
    `Outside-write was not denied by the runtime (${outsideWriteCode ?? 'write succeeded'})`
  );
}
// `has('net')` is false even on runtimes that do not enforce network denial,
// so verify the denial itself: a blocked fetch fails before any connection.
// Port 9 is on the WHATWG bad-port list — undici rejects it before the
// permission hook runs, so use an ordinary closed port instead.
let networkCode;
try {
  await fetch('http://127.0.0.1:43210/');
} catch (error) {
  networkCode = error.cause?.code ?? error.code;
}
if (networkCode !== 'ERR_ACCESS_DENIED') {
  throw new Error(`Network was not denied by the runtime (${networkCode ?? 'request completed'})`);
}
