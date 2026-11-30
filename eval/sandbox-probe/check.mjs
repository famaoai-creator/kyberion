const permissions = process.permission;
if (
  !permissions?.has('fs.write', process.cwd()) ||
  permissions.has('net') ||
  permissions.has('child')
) {
  throw new Error('Unexpected sandbox process permissions');
}
