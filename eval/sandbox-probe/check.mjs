const permissions = process.permission;
if (!permissions?.has('fs.write', process.cwd()) || permissions.has('child')) {
  throw new Error('Unexpected sandbox process permissions');
}
// `has('net')` is false even on runtimes that do not enforce network denial,
// so verify the denial itself: a blocked fetch fails before any connection.
let networkCode;
try {
  await fetch('http://127.0.0.1:9/');
} catch (error) {
  networkCode = error.cause?.code ?? error.code;
}
if (networkCode !== 'ERR_ACCESS_DENIED') {
  throw new Error(`Network was not denied by the runtime (${networkCode ?? 'request completed'})`);
}
